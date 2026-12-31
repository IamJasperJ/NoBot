import type { Hono } from 'hono'
import { z } from 'zod'
import { browserContext } from '../../shared/generation.ts'
import { DomainError } from '../i18n/index.ts'
import { preparePresetImport } from '../prompt/import.ts'
import { presetSchema } from '../prompt/preset.ts'
import { defaultModel } from '../providers/models.ts'
import { ChatSession } from '../runtime/session.ts'
import { cursor, id, input, operation, rev, type Services, uuid, worldId } from './input.ts'

const presetRef = z.strictObject({ id: z.string().min(1).max(64), revision: rev })
const preview = z.strictObject({ revision: rev, operation, browser: browserContext.optional() })
const draftPreview = preview.extend({
  preset: presetSchema.safeExtend({ source: presetRef.optional() }),
  browser: browserContext.pick({ isMobile: true, firstDisplayed: true }).optional(),
})
const createPreset = presetSchema.safeExtend({ copyFrom: presetRef.optional() })
const deletion = z.strictObject({ revision: id })
const removePreset = z.union([
  deletion.extend({ token: z.string().length(64), replacement: presetRef.nullable() }),
  deletion,
])

export function promptRoutes(app: Hono, services: Services) {
  const { store, jobs } = services
  const presets = store.prompts
  const path = '/api/prompt-presets'
  app.get(path, (c) => c.json(presets.list()))
  app.get(`${path}/:id`, (c) => c.json(presets.get(c.req.param('id'))))
  app.post(path, async (c) => {
    const { copyFrom, ...preset } = await input(c, createPreset)
    return c.json(presets.create(preset, copyFrom && { copyFrom }), 201)
  })
  app.post(`${path}/import`, async (c) => {
    const body = await input(
      c,
      z.strictObject({
        source: z.unknown(),
        name: z.string().max(120).optional(),
        orderId: z.string().optional(),
        includeGeneration: z.boolean().optional(),
        merge: z.strictObject({ preset: presetSchema, replace: z.boolean(), useOrder: z.boolean() }).optional(),
      }),
    )
    try {
      const { preset, report, scripts } = preparePresetImport(
        body.source,
        body.name,
        body.orderId,
        body.includeGeneration,
        body.merge,
      )
      if (body.merge) return c.json({ preset, ...report })
      return c.json({ ...presets.create(preset, { scripts }), ...report }, 201)
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error
      const field = error.issues[0]?.path.join('.') || 'prompt_order'
      throw new DomainError('PRESET_IMPORT_INVALID', { field })
    }
  })
  app.post(`${path}/:id/export`, async (c) => {
    const { revision, format, includeScripts, draft } = await input(
      c,
      z.strictObject({
        revision: rev,
        format: z.enum(['native', 'completion']),
        includeScripts: z.boolean().default(false),
        draft: presetSchema.optional(),
      }),
    )
    c.header('Cache-Control', 'no-store')
    return c.json(presets.export({ id: c.req.param('id'), revision }, format, includeScripts, draft))
  })
  app.put(`${path}/:id`, async (c) => {
    const { revision, preset } = await input(c, z.strictObject({ revision: id, preset: presetSchema }))
    return c.json(presets.update(uuid(c), revision, preset))
  })
  app.get(`${path}/:id/removal`, (c) => c.json(presets.removal(uuid(c))))
  app.delete(`${path}/:id`, async (c) => {
    const body = await input(c, removePreset)
    presets.remove(uuid(c), body.revision, 'token' in body ? body : undefined, (chat) => jobs.assertIdle(chat))
    return c.json({ ok: true })
  })
  app.put('/api/worlds/:world/prompt-preset', async (c) => {
    const data = await input(c, z.strictObject({ preset: z.string().min(1).max(64).nullable(), updatedAt: id }))
    return c.json(presets.setWorldPreset(worldId(c), data.preset, data.updatedAt))
  })
  const base = '/api/worlds/:world/chats/:chat'
  app.post(`${base}/prompt-preview`, async (c) => {
    const body = await input(c, z.union([preview, draftPreview]))
    const chat = cursor(c, services, body.revision)
    const draft = 'preset' in body ? body.preset : undefined
    const context = services.panels.context(chat, body.operation, body.browser)
    try {
      const preferences = store.preferences.read()
      const model = store.options(chat).model || preferences.model || defaultModel
      const session = new ChatSession(store, chat, preferences.historyLimit, 'visible', context)
      c.header('Cache-Control', 'no-store')
      return c.json(await session.previewAsync(model, body.operation, c.req.raw.signal, draft))
    } finally {
      services.panels.finish(context)
    }
  })
  app.get(`${base}/messages/:id/prompts`, (c) => {
    const previous = z.enum(['true', 'false']).optional().parse(c.req.query('previous'))
    const request = z.coerce.number().int().positive().default(1).parse(c.req.query('request'))
    c.header('Cache-Control', 'no-store')
    return c.json(store.reports(cursor(c, services), id.parse(Number(c.req.param('id'))), previous === 'true', request))
  })
  app.get(`${base}/runs/:id/prompts`, (c) => {
    const job = jobs.find(cursor(c, services), uuid(c))
    if (!job) return c.json({ error: services.t('任务已结束。') }, 404)
    c.header('Cache-Control', 'no-store')
    return c.json(job.reports)
  })
}
