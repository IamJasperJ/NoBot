import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatCursor } from '../chats/store.ts'
import { playerTurns } from '../chats/timeline.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { builtins, defaultPreset, type Preset, presetSchema } from './preset.ts'

// A key identifies a normal activation. Cooldowns and continuations need a distinct timing origin
// when they share a message with an earlier activation.
export type LoreEvent = string | { key: string; cooling: boolean; continued: boolean }
export interface LoreEffects {
  turn: number
  entries: LoreEvent[]
}
export interface PresetRecord {
  id: string
  revision: number
  builtin: boolean
  preset: Preset
}
export class PromptStore {
  private db: DatabaseSync
  private readonly hooks?: HookBus

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
  }

  // SQLite data_version tracks other connections and total_changes tracks this one.
  // Reuse character and scene data while both counters remain unchanged.
  changeStamp() {
    const local = this.db.prepare('SELECT total_changes() AS n').get()?.n
    const remote = this.db.prepare('PRAGMA data_version').get()?.data_version
    return `${String(local)}/${String(remote)}`
  }

  get(id: string): PresetRecord {
    const builtin = builtins.get(id)
    if (builtin) return { id, revision: 0, builtin: true, preset: structuredClone(builtin) }
    const row = this.db.prepare('SELECT * FROM prompt_presets WHERE id=?').get(id)
    if (!row) throw new DomainError('PROMPT_PRESET_NOT_FOUND')
    return {
      id,
      revision: Number(row.revision),
      builtin: false,
      preset: presetSchema.parse(JSON.parse(String(row.definition))),
    }
  }

  list() {
    return [
      ...Array.from(builtins, ([id, p]) => ({ id, name: p.name, revision: 0, builtin: true })),
      ...this.db
        .prepare("SELECT id,revision,json_extract(definition,'$.name') AS name FROM prompt_presets ORDER BY rowid")
        .all()
        .map((row) => ({ id: String(row.id), name: String(row.name), revision: Number(row.revision), builtin: false })),
    ]
  }

  create(input: Preset) {
    const id = randomUUID()
    this.db.prepare('INSERT INTO prompt_presets VALUES (?,1,?)').run(id, JSON.stringify(presetSchema.parse(input)))
    const preset = this.get(id)
    this.hooks?.emit('preset.changed', { worldId: null, presetId: id, change: 'created' })
    return preset
  }

  update(id: string, revision: number, input: Preset) {
    const res = this.db
      .prepare('UPDATE prompt_presets SET definition=?,revision=revision+1 WHERE id=? AND revision=?')
      .run(JSON.stringify(presetSchema.parse(input)), id, revision)
    if (!res.changes) throw new Conflict('PROMPT_PRESET_CONFLICT')
    const preset = this.get(id)
    this.hooks?.emit('preset.changed', { worldId: null, presetId: id, change: 'updated' })
    return preset
  }

  remove(id: string, revision: number) {
    transaction(this.db, () => {
      if (
        this.db
          .prepare(
            'SELECT 1 FROM worlds WHERE prompt_preset=? UNION ALL SELECT 1 FROM chats WHERE prompt_preset=? LIMIT 1',
          )
          .get(id, id)
      )
        throw new Conflict('PROMPT_PRESET_IN_USE')
      if (!this.db.prepare('DELETE FROM prompt_presets WHERE id=? AND revision=?').run(id, revision).changes)
        throw new Conflict('PROMPT_PRESET_CONFLICT')
      this.hooks?.emit('preset.changed', { worldId: null, presetId: id, change: 'deleted' })
    })
  }

  worldPreset(worldId: number) {
    const row = this.db.prepare('SELECT prompt_preset FROM worlds WHERE id=?').get(worldId)
    if (!row) throw new DomainError('WORLD_NOT_FOUND')
    return row.prompt_preset ? String(row.prompt_preset) : defaultPreset(worldId)
  }

  setWorldPreset(worldId: number, id: string | null, updatedAt: number) {
    return transaction(this.db, () => {
      if (id !== null) this.get(id)
      const row = this.db
        .prepare(`UPDATE worlds SET prompt_preset=?,updated_at=max(updated_at+1,?)
        WHERE id=? AND updated_at=? RETURNING updated_at`)
        .get(id, Date.now(), worldId, updatedAt)
      if (!row) throw new Conflict('WORLD_CONFLICT')
      this.hooks?.emit('preset.bound', { worldId, chatId: null, presetId: id })
      return { preset: this.worldPreset(worldId), updatedAt: Number(row.updated_at) }
    })
  }

  // Author notes count player turns. Lore effects count visible messages on the active branch.
  // Only the longest effect determines how far back we need to look.
  timing(chat: ChatCursor | undefined, window: number) {
    const turn = chat ? playerTurns(this.db, chat) : 0
    const starts = new Map<string, { age: number; cooling: boolean }>()
    let latest: LoreEvent[] = []
    let length = 0
    if (chat?.leaf && window > 0) {
      // Comments and hidden messages do not advance the clock. Tool steps share a single reply node.
      const rows = this.db
        .prepare(`WITH RECURSIVE recent(id,parent_id,age) AS (
          SELECT m.id,m.parent_id,1-m.excluded FROM messages m JOIN chats c ON c.id=m.chat_id
          WHERE m.id=$leaf AND m.chat_id=$chat AND c.world_id=$world
          UNION ALL
          SELECT m.id,m.parent_id,r.age+1-m.excluded FROM recent r CROSS JOIN messages m ON m.id=r.parent_id
          WHERE m.chat_id=$chat AND r.age<$window
        ) SELECT r.id,r.age,a.entries FROM recent r LEFT JOIN lore_activations a ON a.message_id=r.id
          WHERE a.message_id IS NOT NULL OR r.age=$window OR r.parent_id IS NULL`)
        .iterate({ chat: chat.id, leaf: chat.leaf, world: chat.worldId, window })
      for (const row of rows) {
        const distance = Number(row.age)
        length = Math.max(length, distance)
        if (!row.entries) continue
        const entries = JSON.parse(String(row.entries)) as LoreEvent[]
        if (row.id === chat.leaf) latest = entries
        for (const event of entries) {
          const key = typeof event === 'string' ? event : event.key
          // A continuation starts with the reply already present, so exclude that node from its age.
          const age = distance - Number(typeof event !== 'string' && event.continued)
          const cooling = typeof event !== 'string' && event.cooling
          const prior = starts.get(key)
          if (!prior || prior.age > age) starts.set(key, { age, cooling })
        }
      }
    }
    return { turn, length, starts, latest }
  }

  record(messageId: number, effects: LoreEffects) {
    if (effects.entries.length)
      this.db
        .prepare('INSERT INTO lore_activations VALUES (?,?,?)')
        .run(messageId, effects.turn, JSON.stringify(effects.entries))
  }
}
