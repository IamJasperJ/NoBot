import type { Hono } from 'hono'
import { z } from 'zod'
import { themeInput } from '../../shared/themes.ts'
import { id, input, type Services, uuid } from './input.ts'

export function themeRoutes(app: Hono, { store }: Services) {
  const themes = store.themes
  const path = '/api/themes'
  app.get(path, (c) => c.json(themes.list()))
  app.get(`${path}/:id`, (c) => c.json(themes.get(uuid(c))))
  app.post(path, async (c) => c.json(themes.create(await input(c, themeInput)), 201))
  app.put(`${path}/:id`, async (c) => {
    const { revision, ...theme } = await input(c, themeInput.extend({ revision: id }))
    return c.json(themes.update(uuid(c), revision, theme))
  })
  app.delete(`${path}/:id`, async (c) => {
    const { revision } = await input(c, z.strictObject({ revision: id }))
    themes.remove(uuid(c), revision)
    return c.json({ ok: true })
  })
}
