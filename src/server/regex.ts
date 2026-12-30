import type { Hono } from 'hono'
import { z } from 'zod'
import { presetRuleLimit, regexRule, ruleLimit } from '../../shared/regex.ts'
import { globalPatch } from '../regex/global.ts'
import { cursor, input, rev, type Services, uuid } from './input.ts'

export function regexRoutes(app: Hono, services: Services) {
  const { store, jobs } = services
  app.get('/api/regex/global', (c) => c.json(store.regex.global()))
  app.put('/api/regex/global', async (c) => {
    store.regex.replaceGlobal(await input(c, globalPatch))
    return c.json(store.regex.global())
  })
  const path = '/api/worlds/:world/chats/:chat/regex'
  const change = z.strictObject({ revision: rev, rule: regexRule })
  app.get(path, (c) => c.json(store.regex.list(cursor(c, services))))
  app.put(`${path}/status`, async (c) => {
    const { revision, paused } = await input(c, z.strictObject({ revision: rev, paused: z.boolean() }))
    const chat = cursor(c, services)
    jobs.assertIdle(chat)
    return c.json(store.regex.setPaused(chat, revision, paused))
  })
  app.put(`${path}/presets/:id`, async (c) => {
    const { revision, fingerprint, enabled } = await input(
      c,
      z.strictObject({
        revision: rev,
        fingerprint: z.string().length(64),
        enabled: z
          .array(rev.max(presetRuleLimit - 1))
          .max(presetRuleLimit)
          .nullable(),
      }),
    )
    const chat = cursor(c, services)
    jobs.assertIdle(chat)
    return c.json(store.regex.selectPreset(chat, revision, uuid(c), fingerprint, enabled))
  })
  app.put(`${path}/cards/:id`, async (c) => {
    const { revision, fingerprint, enabled } = await input(
      c,
      z.strictObject({
        revision: rev,
        fingerprint: z.string().length(64),
        enabled: z.array(rev.max(ruleLimit - 1)).max(ruleLimit),
      }),
    )
    const chat = cursor(c, services)
    jobs.assertIdle(chat)
    return c.json(store.regex.selectCard(chat, revision, uuid(c), fingerprint, enabled))
  })
  app.post(path, async (c) => {
    const { revision, rule } = await input(c, change)
    const chat = cursor(c, services)
    jobs.assertIdle(chat)
    return c.json(store.regex.change(chat, revision, undefined, rule), 201)
  })
  app.put(`${path}/:id`, async (c) => {
    const { revision, rule } = await input(c, change)
    const chat = cursor(c, services)
    jobs.assertIdle(chat)
    return c.json(store.regex.change(chat, revision, uuid(c), rule))
  })
  app.delete(`${path}/:id`, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: rev }))
    const chat = cursor(c, services)
    jobs.assertIdle(chat)
    return c.json(store.regex.change(chat, revision, uuid(c)))
  })
}
