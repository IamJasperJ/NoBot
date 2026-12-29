import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { HookBus } from '../hooks/bus.ts'
import { DomainError } from '../i18n/index.ts'

export const modelSchema = z
  .string()
  .trim()
  .min(3)
  .max(200)
  .regex(/^[a-z0-9_-]+\/\S+$/i)

// Read the current fields from existing profiles. API writes reject unknown settings.
const storedPreferences = z.object({
  model: modelSchema.nullable(),
  language: z.enum(['zh', 'en']),
  temperature: z.number().min(0).max(2).nullable(),
  maxTokens: z.number().int().min(128).max(65536).nullable(),
  historyLimit: z.number().int().min(4).max(500).nullable(),
  defaultPersona: z.string().min(1).nullable(),
})

export const preferencesSchema = z.strictObject(storedPreferences.shape)
export type Preferences = z.infer<typeof preferencesSchema>
export const defaultPreferences: Preferences = {
  model: null,
  language: 'zh',
  temperature: null,
  maxTokens: null,
  historyLimit: null,
  defaultPersona: null,
}

export class PreferenceStore {
  private db: DatabaseSync
  private readonly hooks?: HookBus

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
  }

  read(): Preferences {
    const row = this.db.prepare('SELECT settings FROM preferences WHERE id=1').get()
    return row ? storedPreferences.parse(JSON.parse(String(row.settings))) : { ...defaultPreferences }
  }

  update(change: Partial<Preferences>) {
    const previous = this.read()
    const next = preferencesSchema.parse({ ...previous, ...change })
    if (
      change.defaultPersona &&
      !this.db.prepare('SELECT 1 FROM characters WHERE id=? AND archived_at IS NULL').get(change.defaultPersona)
    )
      throw new DomainError('INACTIVE_PERSONA')
    this.db.prepare('INSERT OR REPLACE INTO preferences VALUES (1,?)').run(JSON.stringify(next))
    if (
      this.hooks?.has('preferences.changed') &&
      (Object.keys(next) as (keyof Preferences)[]).some((key) => next[key] !== previous[key])
    )
      this.hooks.emit('preferences.changed', { worldId: null, change: 'updated' })
    return next
  }
}
