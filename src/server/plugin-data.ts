import type { Hono } from 'hono'
import { z } from 'zod'
import { draftRequest, draftResult } from '../../shared/drafts.ts'
import { panelAccess, panelCall, pluginId, snapshotRequest } from '../../shared/plugins.ts'
import { scriptSelection } from '../prompt/script-sources.ts'
import { chatId, cursor, input, rev, type Services, uuid, worldId } from './input.ts'

const grant = z.strictObject({
  revision: rev,
  permissions: panelAccess,
  preset: z
    .string()
    .uuid()
    .or(z.string().regex(/^[a-f0-9]{64}$/))
    .optional(),
})
const access = z.strictObject({ token: z.string().uuid() })
const turn = access.extend({ revision: rev })
const call = panelCall
  .extend({ ...access.shape, history: z.string().uuid().nullable().optional() })
  .refine((data) => data.history === undefined || data.op === 'messages.read')

export function pluginDataRoutes(app: Hono, services: Services) {
  const sources = '/api/worlds/:world/chats/:chat/script-sources'
  app.get(sources, (c) => {
    c.header('Cache-Control', 'no-store')
    const chat = cursor(c, services)
    return c.json({ sources: services.store.prompts.sources.list(chat), revision: chat.revision })
  })
  app.put(sources, async (c) => {
    const item = await input(c, scriptSelection)
    const chat = cursor(c, services, item.revision)
    return c.json(
      services.store.transaction(() => {
        services.store.prompts.sources.select(chat, item)
        const next = services.store.configure(chat, {})
        return { sources: services.store.prompts.sources.list(next), revision: next.revision }
      }),
    )
  })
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
  app.post(`${base}/draft`, async (c) => {
    const { token, revision, args, details } = await input(
      c,
      turn.extend({ args: draftRequest, details: z.literal(true).optional() }),
    )
    const chat = cursor(c, services, revision)
    const plugin = pluginId.parse(c.req.param('pluginId'))
    const grant = panels.draftSignal(chat, plugin, token, args.mode === 'context')
    const signal = AbortSignal.any([c.req.raw.signal, grant])
    c.header('Cache-Control', 'no-store')
    const state = await services.jobs.requestDraft(chat, args, signal, plugin)
    if (signal.aborted || state.phase === 'cancelled') return c.json({ error: services.t('已取消') }, 409)
    if (state.phase !== 'completed') return c.json({ error: state.error }, 502)
    const result = draftResult(state.drafts.at(-1)!.text, state.truncated, state.usage)
    return c.json({
      revision,
      result: result.text,
      truncated: result.truncated || undefined,
      ...(details && { finishReason: result.finishReason, usage: result.usage }),
    })
  })
  app.post(`${base}/dialogue`, async (c) => {
    const { token, revision } = await input(c, turn)
    panels.checkDialogue(cursor(c, services, revision), token, pluginId.parse(c.req.param('pluginId')))
    return c.json({ ok: true })
  })
  app.post(`${base}/prompt-channel`, async (c) => {
    const { token, revision } = await input(c, turn)
    c.header('Cache-Control', 'no-store')
    return c.json(panels.openPrompt(cursor(c, services, revision), pluginId.parse(c.req.param('pluginId')), token))
  })
  app.post(`${base}/prompt-channel/:id`, async (c) => {
    const { token, revision, reply } = await input(c, turn.extend({ reply: z.unknown().optional() }))
    c.header('Cache-Control', 'no-store')
    // A reader stays open while generation owns the chat. The channel checks
    // the revision and the grant again at each delivery, without requiring idle.
    return c.json(
      await panels.pollPrompt(
        cursor(c, services),
        pluginId.parse(c.req.param('pluginId')),
        uuid(c),
        token,
        revision,
        reply,
        c.req.raw.signal,
      ),
    )
  })
  app.post(`${base}/snapshot`, async (c) => {
    const { token, revision, keys } = await input(c, snapshotRequest.extend(access.shape))
    const chat = cursor(c, services)
    const plugin = pluginId.parse(c.req.param('pluginId'))
    // Resolve all reads synchronously at one revision. Return nothing if a grant or any read fails.
    return c.json(panels.snapshot(chat, plugin, token, revision, keys))
  })
  app.post(`${base}/data`, async (c) => {
    const data = await input(c, call)
    return c.json(panels.execute(cursor(c, services), pluginId.parse(c.req.param('pluginId')), data))
  })
}
