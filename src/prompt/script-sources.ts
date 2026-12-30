import { hash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { ChatCursor } from '../chats/store.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { defaultPreset } from './preset.ts'
import { type PresetScript, presetScripts } from './scripts.ts'
import type { PromptStore } from './store.ts'

export const scriptSchema = `
  CREATE TABLE IF NOT EXISTS preset_script_details (
    preset_id TEXT NOT NULL,position INTEGER NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    metadata TEXT NOT NULL CHECK(json_valid(metadata)),
    PRIMARY KEY(preset_id,position),
    FOREIGN KEY(preset_id,position) REFERENCES preset_scripts(preset_id,position) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS chat_script_sources (
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('preset','character')),
    source_id TEXT NOT NULL,
    trusted INTEGER NOT NULL CHECK(trusted IN (0,1)),
    enabled TEXT NOT NULL CHECK(json_valid(enabled)),
    token TEXT NOT NULL,
    PRIMARY KEY(chat_id,kind,source_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS script_source_owner ON chat_script_sources(kind,source_id);
  CREATE TRIGGER IF NOT EXISTS clear_card_scripts AFTER DELETE ON characters BEGIN
    DELETE FROM chat_script_sources WHERE kind='character' AND source_id=OLD.id;
  END;
  CREATE TRIGGER IF NOT EXISTS reset_card_scripts AFTER UPDATE OF definition ON characters
  WHEN OLD.definition->'$.extensions.tavern_helper' IS NOT NEW.definition->'$.extensions.tavern_helper'
    OR OLD.definition->'$.extensions.TavernHelper_scripts' IS NOT NEW.definition->'$.extensions.TavernHelper_scripts'
  BEGIN
    DELETE FROM chat_script_sources WHERE kind='character' AND source_id=OLD.id;
  END;
  CREATE TRIGGER IF NOT EXISTS clear_preset_scripts AFTER DELETE ON prompt_presets BEGIN
    DELETE FROM chat_script_sources WHERE kind='preset' AND source_id=OLD.id;
  END;
`

export const scriptSelection = z.strictObject({
  revision: z.number().int().nonnegative(),
  kind: z.enum(['preset', 'character']),
  id: z.string().uuid(),
  fingerprint: z.string().length(64),
  trusted: z.boolean(),
  enabled: z.array(z.string().min(1).max(160)).max(32),
})
type Selection = z.infer<typeof scriptSelection>
type Owner = { kind: Selection['kind']; id: string; name: string }
type Script = Omit<PresetScript, 'id' | 'enabled'> & { id: string; enabled: boolean }
type Source = Owner & { fingerprint: string; trusted: boolean; scripts: Script[]; skipped: number }
export type ScriptSource = Omit<Source, 'scripts'> & { scripts: Omit<Script, 'content'>[] }
type Binding = { id: string; revision: number; scripts: number; restricted?: boolean; composite?: boolean }
const digest = (value: unknown) => hash('sha256', JSON.stringify(value))
const cardScripts = `FROM chat_participants p JOIN characters a ON a.id=p.character_id
 LEFT JOIN chat_script_sources s ON s.chat_id=p.chat_id AND s.kind='character' AND s.source_id=a.id
 WHERE p.chat_id=? AND p.controller='ai'`

// Authorize entire immutable bundles. The selected card, chat and effective preset are always server-derived.
export class ScriptSources {
  private readonly db: DatabaseSync
  private readonly prompts: PromptStore
  private readonly current
  private readonly approved
  constructor(db: DatabaseSync, prompts: PromptStore) {
    this.db = db
    this.prompts = prompts
    this.current = db.prepare(`SELECT coalesce(c.prompt_preset,w.prompt_preset,?) id,coalesce(p.revision,0) revision,
    s.trusted,s.enabled,s.token,
    (SELECT count(*) FROM preset_scripts a LEFT JOIN preset_script_details d ON d.preset_id=a.preset_id AND d.position=a.position
      WHERE a.preset_id=p.id AND coalesce(d.enabled,1)) n
    FROM chats c JOIN worlds w ON c.world_id=w.id LEFT JOIN prompt_presets p ON p.id=coalesce(c.prompt_preset,w.prompt_preset)
    LEFT JOIN chat_script_sources s ON s.chat_id=c.id AND s.kind='preset' AND s.source_id=p.id
    WHERE c.id=? AND c.world_id=?`)
    this.approved = db.prepare(`SELECT s.token,json_array_length(s.enabled) n ${cardScripts} AND s.trusted=1
     AND json_array_length(s.enabled)>0 ORDER BY p.position,p.rowid`)
  }

  // This hot path reads IDs and counts only, including for large group cards.
  binding(chat: ChatCursor): Binding | undefined {
    const preset = this.current.get(defaultPreset(chat.worldId), chat.id, chat.worldId)
    if (!preset) return
    const cards = this.approved.all(chat.id)
    const count = preset.token ? (preset.trusted ? JSON.parse(String(preset.enabled)).length : 0) : Number(preset.n)
    const scripts = cards.reduce((n, card) => n + Number(card.n), Number(count))
    if (!scripts) return
    const id =
      cards.length || preset.token
        ? digest([chat.id, preset.id, preset.token, cards.map((card) => card.token)])
        : String(preset.id)
    return {
      id,
      scripts,
      revision: Number(preset.revision),
      ...(cards.length || preset.token ? { composite: true } : {}),
      ...(cards.length ? { restricted: true } : {}),
    }
  }

  private collect(chat: ChatCursor, active = false) {
    const preset = this.current.get(defaultPreset(chat.worldId), chat.id, chat.worldId)
    if (!preset) throw new DomainError('CHAT_NOT_FOUND')
    const sources: Source[] = []
    function add(owner: Owner, items: PresetScript[], state: NonNullable<typeof preset>, skipped = 0) {
      if (!items.length && !skipped) return
      const trusted = state.token ? !!state.trusted : owner.kind === 'preset'
      if (active && !trusted) return
      const selected = state.token ? new Set<string>(JSON.parse(String(state.enabled))) : undefined
      const seen = new Set<string>()
      const scripts = items.map((script, index) => {
        let id = script.id ?? digest([owner.kind, owner.id, index, script.content])
        if (seen.has(id)) id = digest([id, index, owner.id])
        seen.add(id)
        return { ...script, id, enabled: selected ? selected.has(id) : script.enabled !== false }
      })
      const fingerprint = active ? '' : digest([owner.kind, owner.id, items, state.token])
      sources.push({ ...owner, scripts, trusted, fingerprint, skipped })
    }
    const id = String(preset.id)
    if (!active || preset.n || preset.token) {
      const scripts = this.prompts.scripts(id)
      if (scripts.length) add({ kind: 'preset', id, name: this.prompts.get(id).preset.name }, scripts, preset)
    }
    const rows =
      this.db.prepare(`SELECT a.id,a.name,s.trusted,s.enabled,s.token,a.definition->'extensions' AS extensions
     ${cardScripts} ${active ? 'AND s.trusted=1 AND json_array_length(s.enabled)>0' : ''} ORDER BY p.position,p.rowid`)
    for (const row of rows.iterate(chat.id)) {
      const { scripts, skipped } = presetScripts(JSON.parse(String(row.extensions ?? '{}')), 'character')
      add({ kind: 'character', id: String(row.id), name: String(row.name) }, scripts, row, skipped)
    }
    return sources
  }

  list(chat: ChatCursor): ScriptSource[] {
    return this.collect(chat).map(({ scripts, ...source }) => ({
      ...source,
      scripts: scripts.map(({ content: _, ...script }) => script),
    }))
  }

  select(chat: ChatCursor, selection: Selection) {
    const { kind, id, fingerprint, trusted, enabled } = selection
    const source = this.list(chat).find((row) => row.kind === kind && row.id === id)
    if (!source || source.fingerprint !== fingerprint) throw new Conflict('CHAT_REVISION_CONFLICT')
    if (new Set(enabled).size !== enabled.length || enabled.some((key) => !source.scripts.some((s) => s.id === key)))
      throw new DomainError('PLUGIN_DATA_INVALID')
    this.db
      .prepare(`INSERT INTO chat_script_sources(chat_id,kind,source_id,trusted,enabled,token) VALUES(?,?,?,?,?,?)
     ON CONFLICT(chat_id,kind,source_id) DO UPDATE SET trusted=excluded.trusted,enabled=excluded.enabled,token=excluded.token`)
      .run(chat.id, kind, id, Number(trusted), JSON.stringify(enabled), randomUUID())
  }

  load(chat: ChatCursor, binding: string) {
    const current = this.binding(chat)
    if (!current || current.id !== binding) throw new DomainError('PLUGIN_ACCESS_DENIED')
    const scripts = this.collect(chat, true).flatMap(({ kind, id, name, scripts }) =>
      scripts.filter((s) => s.enabled).map((script) => ({ ...script, source: { kind, id, name } })),
    )
    if (!scripts.length || scripts.length !== current.scripts) throw new Conflict('CHAT_REVISION_CONFLICT')
    return scripts
  }
}
