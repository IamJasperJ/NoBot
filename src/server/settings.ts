import type { Hono } from 'hono'
import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import { defaultModel, listProviders, modelRequest, models, resolveModel, saveKey } from '../providers/models.ts'
import { modelSchema, preferencesSchema } from '../storage/preferences.ts'
import { input, type Services, uuid } from './input.ts'

const loginProvider = z.enum(['openai', 'openai-codex'])

export function settingsRoutes(app: Hono, { store, auth }: Services) {
  app.get('/api/app-settings', (c) => c.json(store.preferences.read()))
  app.patch('/api/app-settings', async (c) => {
    const data = await input(c, preferencesSchema.partial())
    if (data.model) resolveModel(data.model)
    return c.json(store.preferences.update(data))
  })
  app.get('/api/providers', async (c) =>
    c.json({
      providers: await listProviders(),
      defaultModel: defaultModel(),
      pending: auth.get()?.status === 'waiting' ? auth.get()?.id : null,
    }),
  )
  app.post('/api/providers/test', async (c) => {
    const data = await input(c, z.strictObject({ model: modelSchema }))
    const { model, apiKey } = await modelRequest(data.model)
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20000)])
    try {
      const reply = await models.completeSimple(
        model,
        {
          messages: [{ role: 'user', content: 'Respond with OK.', timestamp: Date.now() }],
        },
        { apiKey, signal, maxTokens: 128 },
      )
      if (reply.stopReason === 'stop' || reply.stopReason === 'length') return c.json({ ok: true })
    } catch {
      // Provider errors can contain request headers. Report only whether the connection succeeded.
    }
    throw new DomainError('PROVIDER_CONNECTION_FAILED')
  })
  app.put('/api/providers/:id/key', async (c) => {
    const body = await input(
      c,
      z.strictObject({ apiKey: z.string().min(1).max(10000), baseUrl: z.string().max(2048).optional() }),
    )
    await saveKey(c.req.param('id'), body)
    return c.json({ ok: true })
  })
  app.delete('/api/providers/:id/key', async (c) => {
    await saveKey(c.req.param('id'))
    return c.json({ ok: true })
  })
  app.post('/api/login', async (c) => {
    const { provider } = await input(c, z.strictObject({ provider: loginProvider }))
    return c.json(auth.start(provider), 202)
  })
  app.get('/api/login/:id', (c) => c.json(auth.get(uuid(c))))
  app.delete('/api/login/:id', async (c) => {
    await auth.stop(uuid(c))
    return c.json({ ok: true })
  })
  app.delete('/api/providers/:id/oauth', async (c) => {
    await auth.logout(loginProvider.parse(c.req.param('id')))
    return c.json({ ok: true })
  })
}
