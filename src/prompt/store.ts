import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ExchangePreset, PresetFormat } from '../../shared/prompt-exchange.ts'
import { branchRanges } from '../chats/branch-path.ts'
import type { ChatCursor } from '../chats/store.ts'
import { playerTurns } from '../chats/timeline.ts'
import type { HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { encodePreset, orderProfiles } from './archive.ts'
import { builtins, defaultPreset, type Preset, presetSchema } from './preset.ts'
import { type PresetRef, presetImpact, type Replacement, removePreset, verifyPreset } from './removal.ts'
import { ScriptSources } from './script-sources.ts'
import type { PresetScript } from './scripts.ts'
import { createSnapshotReader } from './snapshot.ts'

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
  scripts: number
  preset: Preset
}
export type PresetDraft = Preset & { source?: PresetRef }

type Attachments = { scripts: PresetScript[] } | { copyFrom: PresetRef }

// The index covers this count. Large script bodies are only read when a panel starts.
const scriptCount = '(SELECT count(*) FROM preset_scripts WHERE preset_id=p.id) AS scripts'

export class PromptStore {
  private db: DatabaseSync
  private readonly hooks?: HookBus
  readonly sources: ScriptSources
  readonly snapshot: ReturnType<typeof createSnapshotReader>
  private cached?: PresetRecord

  constructor(db: DatabaseSync, hooks?: HookBus) {
    this.db = db
    this.hooks = hooks
    this.snapshot = createSnapshotReader(db)
    this.sources = new ScriptSources(db, this)
  }

  draft({ source, ...preset }: PresetDraft) {
    if (source) verifyPreset(this.db, source)
    return { preset, id: 'preview', revision: 0, builtin: !!source && builtins.has(source.id) }
  }

  // Only the compiler shares the latest validated preset. Editors always get an independent value.
  forPrompt(id: string) {
    const previous = this.cached
    if (this.db.isTransaction) return this.get(id)
    if (
      previous?.id === id &&
      (previous.builtin ||
        this.db.prepare('SELECT revision FROM prompt_presets WHERE id=?').get(id)?.revision === previous.revision)
    )
      return previous
    this.cached = this.get(id)
    return this.cached
  }

  get(id: string): PresetRecord {
    const builtin = builtins.get(id)
    if (builtin) return { id, revision: 0, builtin: true, scripts: 0, preset: structuredClone(builtin) }
    const row = this.db.prepare(`SELECT definition, revision, ${scriptCount} FROM prompt_presets p WHERE id=?`).get(id)
    if (!row) throw new DomainError('PROMPT_PRESET_NOT_FOUND')
    return {
      id,
      revision: Number(row.revision),
      builtin: false,
      scripts: Number(row.scripts),
      preset: presetSchema.parse(JSON.parse(String(row.definition))),
    }
  }

  list() {
    return [
      ...Array.from(builtins, ([id, p]) => ({ id, name: p.name, revision: 0, builtin: true, scripts: 0 })),
      ...this.db
        .prepare(
          `SELECT id, revision, json_extract(definition,'$.name') AS name, ${scriptCount} FROM prompt_presets p ORDER BY rowid`,
        )
        .all()
        .map((row) => ({
          id: String(row.id),
          name: String(row.name),
          revision: Number(row.revision),
          builtin: false,
          scripts: Number(row.scripts),
        })),
    ]
  }

  scriptBinding(chat: ChatCursor) {
    return this.sources.binding(chat)
  }

  scripts(id: string): PresetScript[] {
    return this.db
      .prepare(
        `SELECT s.name,s.content,d.metadata FROM preset_scripts s LEFT JOIN preset_script_details d USING(preset_id,position) WHERE s.preset_id=? ORDER BY s.position`,
      )
      .all(id)
      .map((row) => ({
        name: String(row.name),
        content: String(row.content),
        ...JSON.parse(String(row.metadata ?? '{}')),
      }))
  }

  // 附件只在明确导出时读取。版本校验避免将新版本的附件和旧草稿拼成同一个文件。
  export(ref: PresetRef, format: PresetFormat, includeScripts: boolean, draft?: Preset) {
    verifyPreset(this.db, ref)
    const row = this.db.prepare('SELECT profiles FROM preset_orders WHERE preset_id=?').get(ref.id)
    const profiles = row ? orderProfiles.parse(JSON.parse(String(row.profiles))) : undefined
    const scripts = includeScripts ? this.scripts(ref.id) : []
    return encodePreset(draft ?? this.get(ref.id).preset, format, profiles, scripts)
  }

  create({ orderProfiles: profiles, ...input }: ExchangePreset, attachments?: Attachments) {
    const id = randomUUID()
    const definition = JSON.stringify(presetSchema.parse(input))
    return transaction(this.db, () => {
      this.db.prepare('INSERT INTO prompt_presets VALUES (?,1,?)').run(id, definition)
      if (attachments && 'copyFrom' in attachments) {
        const source = attachments.copyFrom
        verifyPreset(this.db, source)
        this.db
          .prepare('INSERT INTO preset_orders SELECT ?,profiles FROM preset_orders WHERE preset_id=?')
          .run(id, source.id)
        this.db
          .prepare(`INSERT INTO preset_scripts SELECT ?, position, name, content
          FROM preset_scripts WHERE preset_id=?`)
          .run(id, source.id)
        this.db
          .prepare(
            'INSERT INTO preset_script_details SELECT ?,position,enabled,metadata FROM preset_script_details WHERE preset_id=?',
          )
          .run(id, source.id)
      } else if (attachments?.scripts.length) {
        const add = this.db.prepare('INSERT INTO preset_scripts VALUES (?,?,?,?)')
        const detail = this.db.prepare('INSERT INTO preset_script_details VALUES(?,?,?,?)')
        for (const [position, { name, content, ...metadata }] of attachments.scripts.entries()) {
          add.run(id, position, name, content)
          if (Object.keys(metadata).length)
            detail.run(id, position, Number(metadata.enabled !== false), JSON.stringify(metadata))
        }
      }
      if (profiles)
        this.db
          .prepare('INSERT INTO preset_orders(preset_id,profiles) VALUES (?,?)')
          .run(id, JSON.stringify(orderProfiles.parse(profiles)))
      const preset = this.get(id)
      this.hooks?.emit('preset.changed', { worldId: null, presetId: id, change: 'created' })
      return preset
    })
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

  removal(id: string) {
    return presetImpact(this.db, id).preview
  }

  remove(id: string, revision: number, choice?: Replacement, assertIdle?: (chat: ChatCursor) => void) {
    removePreset(this.db, this.hooks, { id, revision }, choice, assertIdle)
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
  // Timers only need the distance to recorded events. Delay alone needs a minimum visible length.
  timing(chat: ChatCursor | undefined, duration: number, delay = duration) {
    const turn = chat ? playerTurns(this.db, chat) : 0
    const starts = new Map<string, { age: number; cooling: boolean }>()
    let latest: LoreEvent[] = []
    let length = 0
    if (chat?.leaf && (duration || delay)) {
      const ranges = branchRanges(this.db, chat)
      const events = this.db.prepare(`SELECT a.message_id,a.entries FROM lore_activations a
        CROSS JOIN messages m ON m.id=a.message_id AND m.chat_id=?
        WHERE a.message_id BETWEEN ? AND ? AND m.excluded=0 ORDER BY a.message_id DESC LIMIT ?`)
      const visible = this.db.prepare(`SELECT count(*) AS n FROM (
        SELECT 1 FROM messages WHERE chat_id=? AND id BETWEEN ? AND ? AND excluded=0 ORDER BY id DESC LIMIT ?)`)
      const count = (first: number, last: number, limit: number) => Number(visible.get(chat.id, first, last, limit)!.n)
      for (let i = ranges.length - 1; i >= 0; i--) {
        const { first, last } = ranges[i]!
        let end = last
        if (length < duration) {
          for (const row of events.iterate(chat.id, first, last, duration - length)) {
            const id = Number(row.message_id)
            const entries = JSON.parse(String(row.entries)) as LoreEvent[]
            // Newer activations supersede older ones. Measure each gap only for a newly seen timer.
            if (entries.every((event) => starts.has(typeof event === 'string' ? event : event.key))) continue
            length += count(id, end, duration + 1 - length)
            end = id - 1
            if (length > duration) break
            if (id === chat.leaf) latest = entries
            for (const event of entries) {
              const key = typeof event === 'string' ? event : event.key
              // A continuation starts with the reply already present, so exclude that node from its age.
              const age = length - Number(typeof event !== 'string' && event.continued)
              const cooling = typeof event !== 'string' && event.cooling
              const prior = starts.get(key)
              if (!prior || prior.age > age) starts.set(key, { age, cooling })
            }
            if (length === duration) break
          }
        }
        // No older event can exist before the first segment. Avoid counting an entire long story
        // just because an imported entry with a long cooldown has never activated.
        const needed = i ? Math.max(delay, duration) : delay
        if (length >= needed) break
        length += count(first, end, needed - length)
        if (length >= needed) break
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
