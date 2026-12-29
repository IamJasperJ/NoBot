import type { Hono } from 'hono'
import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'
import { generationCapabilities } from '../prompt/generation.ts'
import { limitChange } from '../providers/capabilities.ts'
import { completionOptions } from '../providers/completions.ts'
import { discoverModels } from '../providers/discover.ts'
import { endpointInput } from '../providers/endpoints.ts'
import { defaultModel } from '../providers/models.ts'
import { libraryPatch } from '../storage/model-library.ts'
import { modelSchema, preferencesSchema } from '../storage/preferences.ts'
import { id, input, type Services, uuid } from './input.ts'

const loginProvider = z.enum(['openai', 'openai-codex'])

export function settingsRoutes(app: Hono, { store, auth }: Services) {
  const { endpoints, models, resolveModel, listProviders, modelRequest, saveKey, shared } = store.catalog
  const { listEndpoints, saveEndpoint, removeEndpoint } = endpoints
  app.get('/api/app-settings', (c) => c.json(store.preferences.read()))
  app.patch('/api/app-settings', async (c) => {
    const data = await input(c, preferencesSchema.partial())
    if (data.model) resolveModel(data.model)
    return c.json(
      store.transaction(() => {
        if (data.model) store.modelLibrary.use(data.model)
        return store.preferences.update(data)
      }),
    )
  })
  app.patch('/api/model-library', async (c) => {
    const change = await input(c, libraryPatch)
    if (change.favorite || change.alias) {
      resolveModel(change.model)
      if (
        store.catalog.redactKeys(change.model) !== change.model ||
        (change.alias && store.catalog.redactKeys(change.alias) !== change.alias)
      )
        throw new DomainError('INVALID_MODEL_NAME')
    }
    return c.json(store.modelLibrary.edit(change))
  })
  app.get('/api/providers', async (c) =>
    c.json({
      providers: await listProviders(),
      endpoints: listEndpoints(),
      library: store.modelLibrary.list(),
      shared: shared?.list() ?? [],
      restricted: store.catalog.restricted,
      defaultModel,
      pending: auth.get()?.status === 'waiting' ? auth.get()?.id : null,
    }),
  )
  app.get('/api/providers/capabilities', (c) => {
    const model = modelSchema.parse(c.req.query('model') || store.preferences.read().model || defaultModel)
    const selected = resolveModel(model)
    return c.json({ model, label: selected.name, ...generationCapabilities(selected) })
  })
  app.post('/api/providers/:id/models', async (c) =>
    c.json(await discoverModels(store.catalog, c.req.param('id'), c.req.raw.signal)),
  )
  app.put('/api/endpoints/:id/limits', async (c) =>
    c.json(await endpoints.setModelLimits(c.req.param('id'), await input(c, limitChange))),
  )
  app.post('/api/endpoints', async (c) => c.json(await saveEndpoint(await input(c, endpointInput)), 201))
  app.put('/api/endpoints/:id', async (c) => {
    const { revision, ...values } = await input(c, endpointInput.extend({ revision: id }))
    return c.json(await saveEndpoint(values, { id: c.req.param('id'), revision }))
  })
  app.delete('/api/endpoints/:id', async (c) => {
    const key = c.req.param('id')
    const { revision } = await input(c, z.strictObject({ revision: id }))
    await removeEndpoint(key, revision, () => store.usesConnection(key))
    store.modelLibrary.forgetEndpoint(key)
    return c.json({ ok: true })
  })
  app.post('/api/providers/test', async (c) => {
    const data = await input(c, z.strictObject({ model: modelSchema }))
    const { model, apiKey, connection, transport } = await modelRequest(data.model)
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(20000)])
    try {
      const options = { apiKey, signal, fetch: transport, maxTokens: Math.min(128, model.maxTokens) }
      const message = { role: 'user' as const, content: 'Respond with OK.', timestamp: Date.now() }
      const context = { messages: [message] }
      const reply =
        model.provider === 'compatible'
          ? await models.complete(model, context, {
              ...options,
              ...completionOptions(model, { connection, transport }),
            })
          : await models.completeSimple(model, context, options)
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
