import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { type ModelPreference, recentModelLimit } from '../../shared/endpoints.ts'
import { transaction } from './database.ts'
import { modelSchema } from './preferences.ts'

export const libraryPatch = z
  .strictObject({
    model: modelSchema,
    alias: z
      .string()
      .trim()
      .max(60)
      .regex(/^[^\p{Cc}]*$/u)
      .optional(),
    favorite: z.boolean().optional(),
  })
  .refine((v) => v.alias !== undefined || v.favorite !== undefined)

export const modelLibrarySchema = `
  CREATE TABLE IF NOT EXISTS model_library (
    model TEXT PRIMARY KEY,
    alias TEXT NOT NULL DEFAULT '',
    favorite INTEGER NOT NULL DEFAULT 0 CHECK(favorite IN (0,1)),
    last_used INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS model_recents ON model_library(last_used DESC);
`

// One account database owns one library. Keys always include the connection, even for identical model names.
export class ModelLibrary {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  list(): ModelPreference[] {
    return this.db
      .prepare('SELECT * FROM model_library ORDER BY last_used DESC, model')
      .all()
      .map((row) => ({
        model: String(row.model),
        alias: String(row.alias),
        favorite: !!row.favorite,
        recent: row.last_used !== null,
      }))
  }

  edit(change: z.infer<typeof libraryPatch>) {
    const { model, alias, favorite } = libraryPatch.parse(change)
    const pinned = favorite === undefined ? null : Number(favorite)
    return transaction(this.db, () => {
      this.db
        .prepare(`INSERT INTO model_library(model,alias,favorite) VALUES(?,coalesce(?,''),coalesce(?,0))
        ON CONFLICT(model) DO UPDATE SET alias=coalesce(?,alias),favorite=coalesce(?,favorite)`)
        .run(model, alias ?? null, pinned, alias ?? null, pinned)
      this.prune()
      return this.list()
    })
  }

  use(model: string) {
    const last = this.db.prepare('SELECT model,last_used FROM model_library ORDER BY last_used DESC LIMIT 1').get()
    if (last?.model === model && last.last_used !== null) return
    transaction(this.db, () => {
      this.db
        .prepare(`INSERT INTO model_library(model,last_used) VALUES(?,?)
        ON CONFLICT(model) DO UPDATE SET last_used=excluded.last_used`)
        .run(model, Math.max(Date.now(), Number(last?.last_used ?? 0) + 1))
      this.db.exec(`UPDATE model_library SET last_used=NULL WHERE model IN (
        SELECT model FROM model_library WHERE last_used IS NOT NULL ORDER BY last_used DESC LIMIT -1 OFFSET ${recentModelLimit})`)
      this.prune()
    })
  }

  forgetEndpoint(id: string) {
    this.db.prepare('DELETE FROM model_library WHERE instr(model,?)=1').run(`${id}/`)
  }

  private prune() {
    this.db.exec("DELETE FROM model_library WHERE alias='' AND favorite=0 AND last_used IS NULL")
  }
}
