import type { Hono } from 'hono'
import { z } from 'zod'
import { browserContext } from '../../shared/generation.ts'
import { DomainError } from '../i18n/index.ts'
import { planGeneration } from '../prompt/generation.ts'
import { budgetFields, cardVariables, personaText } from '../prompt/templates.ts'
import { defaultModel } from '../providers/models.ts'
import { promptPolicy } from '../providers/prompt.ts'
import { worldRules } from '../worlds/world.ts'
import { cursor, input, key, rev, type Services } from './input.ts'

const preview = z.strictObject({
  revision: rev,
  browser: browserContext.omit({ projection: true, injections: true }).optional(),
  text: z.string().min(1).max(40000),
  target: key.optional(),
  input: z.string().max(40000).optional(),
})

// Use the same read-only macro environment as chat messages. Never call a model, tool or plugin during inspection.
export function macroRoutes(app: Hono, services: Services) {
  const { store } = services
  app.post('/api/worlds/:world/chats/:chat/macro-preview', async (c) => {
    const data = await input(c, preview)
    const chat = cursor(c, services, data.revision)
    const members = store.participants.list(chat, true)
    const actors = members.filter((m) => m.controller === 'ai')
    const user = members.find((m) => m.controller === 'human')
    const assistant = data.target ? actors.find((m) => m.id === data.target) : actors[0]
    if (data.target && !assistant) throw new DomainError('INVALID_ACTOR')
    const shared = !worldRules(chat.worldId).isDefault
    const settings = store.options(chat)
    const prefs = store.preferences.read()
    const { preset } = store.prompts.get(settings.promptPreset ?? store.prompts.worldPreset(chat.worldId))
    const model = settings.model ?? prefs.model ?? defaultModel
    const now = Date.now()
    const speakers = { user, assistant }
    let limits: ReturnType<typeof budgetFields> | undefined
    if (/\{\{\s*max(?:prompt|context|response)/i.test(data.text)) {
      const selected = store.catalog.resolveModel(model)
      const { budget } = planGeneration(
        selected,
        prefs,
        preset.generation,
        undefined,
        preset.samplingMode,
        promptPolicy(selected, shared, preset).structured,
        preset.completion,
      )
      limits = budgetFields(budget)
    }
    const renderer = store.macros(chat, {
      browser: data.browser,
      model,
      now,
      speaker: assistant?.id,
      speakers,
      input: data.input,
      fields: (scope) => ({
        ...cardVariables(speakers, actors, personaText(user, shared), settings.scene, false, scope),
        ...limits,
      }),
    })
    const unsupported = new Set<string>()
    const text = renderer.message(data.text, 'user', assistant?.id, unsupported)
    return c.json({ text, unsupported: [...unsupported] })
  })
}
