import type { Context } from 'hono'
import { z } from 'zod'
import { groupGeneration, replyModes } from '../../shared/group.ts'
import { personaInjection } from '../../shared/persona.ts'
import { characterBook } from '../characters/character.ts'
import type { ChatStore } from '../chats/store.ts'
import { Conflict, DomainError, type Translator } from '../i18n/index.ts'
import type { createBookImports } from '../imports/books.ts'
import type { createCardImports } from '../imports/cards.ts'
import { quickReplies } from '../play/schema.ts'
import type { PanelSessions } from '../plugins/panels.ts'
import { noteSchema } from '../prompt/preset.ts'
import type { Generations } from '../runtime/generations.ts'
import type { LoginManager } from '../runtime/login.ts'
import { modelSchema } from '../storage/preferences.ts'

export const importSource = z.string().trim().min(1).max(4096)
export interface Services {
  panels: PanelSessions
  cardImports: ReturnType<typeof createCardImports>
  bookImports: ReturnType<typeof createBookImports>
  store: ChatStore
  jobs: Generations
  auth: LoginManager
  t: Translator
}

export const id = z.number().int().positive()
export const rev = z.number().int().nonnegative()
export const key = z.string().uuid()
export const avatar = z
  .string()
  .regex(/^\/api\/images\/[a-f0-9]{64}$/)
  .nullable()
const short = z.string().max(120)
const text = z.string().max(40000)
const editable = {
  name: short.trim().min(1),
  avatar,
  description: text,
  publicDescription: z.string().max(4000),
  personaInjection,
  personality: text,
  talkativeness: z.number().min(0).max(1),
  scenario: text,
  greeting: text,
  alternateGreetings: z.array(text).max(100),
  exampleDialogue: text,
  systemPrompt: text,
  postHistoryInstructions: text,
  tags: z.array(short).max(100),
}
export const override = z.strictObject(editable).partial()
export const card = z
  .strictObject({
    ...editable,
    creator: short,
    creatorNotes: text,
    characterVersion: short,
    characterBook: characterBook.nullable(),
    extensions: z.record(z.string(), z.unknown()),
  })
  .partial()
  .required({ name: true })
export const world = z.strictObject({
  name: short.trim().min(1),
  description: text,
  worldTime: z.string().max(160).nullable(),
})
export const roster = z.strictObject({
  player: key.nullable(),
  actors: z.array(key).max(12),
  muted: z.array(key).max(12),
})
export const options = z
  .strictObject({
    title: short.trim().min(1),
    mode: z.enum(replyModes),
    allowSelfReplies: z.boolean(),
    groupGeneration,
    quickReplies,
    pinned: z.boolean(),
    scene: text,
    promptPreset: z.string().min(1).max(64).nullable(),
    authorNote: noteSchema.nullable(),
    model: modelSchema.nullable(),
    syncWorldTime: z.boolean(),
  })
  .partial()
export { operation } from '../../shared/generation.ts'

export const pageSize = z.coerce.number().int().min(1).max(100).default(40)
export const flag = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional()

// Fetch one extra row to detect the next page without counting the entire collection.
export function sendPage<T extends { id: number | string }>(c: Context, items: T[], limit: number) {
  if (items.length > limit) {
    c.header('X-NoBot-Next', String(items[limit - 1]!.id))
    items.length = limit
  }
  return c.json(items)
}

export async function input<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  if (!c.req.header('content-type')?.includes('application/json')) throw new DomainError('JSON_REQUIRED')
  let payload: unknown
  try {
    payload = await c.req.json()
  } catch {
    throw new DomainError('REQUEST_READ_FAILED')
  }
  return schema.parse(payload)
}

export const worldId = (c: Context) => id.parse(Number(c.req.param('world')))
export const chatId = (c: Context) => id.parse(Number(c.req.param('chat')))
export const uuid = (c: Context, name = 'id') => key.parse(c.req.param(name))
export const cursor = (c: Context, services: Services, revision?: number) => {
  const chat = services.store.cursor(chatId(c), worldId(c))
  if (revision !== undefined) {
    if (chat.revision !== revision) throw new Conflict('CHAT_REVISION_CONFLICT')
    services.jobs.assertIdle(chat)
  }
  return chat
}
