import type { DatabaseSync } from 'node:sqlite'
import type { JsonValue } from '../../shared/variables.ts'
import { segments } from '../chats/branch-path.ts'
import type { ChatCursor } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { scopedReader, VariableDocuments } from './documents.ts'
import { VariableTurn } from './runtime.ts'
import {
  type VariableChange,
  type VariableSettings,
  type VariableView,
  variableChange,
  variableSettings,
  variableTable,
} from './schema.ts'

const recent = new WeakMap<DatabaseSync, { stamp: string; view: VariableView }>()
const ranked = `${segments}, ranked AS (
  SELECT character_id,name,value,message_id,
    row_number() OVER(PARTITION BY character_id,name ORDER BY message_id DESC) AS position
  FROM variable_changes v WHERE v.chat_id=$chat AND
  (v.message_id IS NULL OR EXISTS(SELECT 1 FROM selected WHERE v.message_id BETWEEN first_id AND last_id))
)`

export function readVariables(db: DatabaseSync, chat: ChatCursor): VariableView {
  // Share a read-only snapshot across pages. Skip it in transactions and refresh it after local or external writes.
  if (db.isTransaction) return loadVariables(db, chat)
  const row = db.prepare('SELECT total_changes() AS changes,data_version AS version FROM pragma_data_version').get()!
  const stamp = [chat.worldId, chat.id, chat.leaf, chat.revision, row.changes, row.version].join('/')
  const previous = recent.get(db)
  if (previous?.stamp === stamp) return previous.view
  const view = loadVariables(db, chat)
  for (const entry of view.entries) Object.freeze(entry)
  Object.freeze(view.entries)
  Object.freeze(view)
  recent.set(db, { stamp, view })
  return view
}

function loadVariables(db: DatabaseSync, chat: ChatCursor): VariableView {
  const settings = db
    .prepare(`SELECT v.macros,v.tools FROM chats c
      LEFT JOIN variable_settings v ON v.chat_id=c.id WHERE c.id=? AND c.world_id=?`)
    .get(chat.id, chat.worldId)
  if (!settings) throw new DomainError('CHAT_NOT_FOUND')
  // Resolve each key's latest write on the selected path only, excluding sibling branches.
  const rows = db
    .prepare(`${ranked} SELECT character_id,name,value FROM ranked
      WHERE position=1 AND value IS NOT NULL ORDER BY character_id,name`)
    .all({ chat: chat.id, world: chat.worldId, leaf: chat.leaf })
  const entries = rows.map((row) => ({
    characterId: row.character_id === null ? null : String(row.character_id),
    name: String(row.name),
    value: String(row.value),
  }))
  return { macros: !!settings.macros, tools: !!settings.tools, entries }
}

export class VariableStore {
  readonly documents: VariableDocuments
  private readonly db: DatabaseSync
  private readonly advance: (chat: ChatCursor) => ChatCursor
  constructor(db: DatabaseSync, advance: (chat: ChatCursor) => ChatCursor) {
    this.db = db
    this.documents = new VariableDocuments(db)
    this.advance = advance
  }

  read(chat: ChatCursor): VariableView {
    return readVariables(this.db, chat)
  }

  values(chat: ChatCursor, characterId: string | null): Record<string, JsonValue> {
    const rows = this.db
      .prepare(`${ranked} SELECT r.name,r.value,j.name IS NOT NULL AS structured FROM ranked r
        LEFT JOIN variable_json j ON j.chat_id=$chat AND j.anchor=coalesce(r.message_id,0)
          AND j.actor=coalesce(r.character_id,'') AND j.name=r.name
        WHERE position=1 AND value IS NOT NULL AND character_id IS $actor ORDER BY r.name`)
      .all({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, actor: characterId })
    return Object.fromEntries(
      rows.map((r) => [String(r.name), r.structured ? JSON.parse(String(r.value)) : String(r.value)]),
    )
  }

  // Store only changed keys at the branch tip. Unchanged generated values retain their invalidation rules.
  replace(chat: ChatCursor, characterId: string | null, input: unknown) {
    const values = variableTable.parse(input)
    return transaction(this.db, () => {
      const previous = this.values(chat, characterId)
      const changes: VariableChange[] = Object.keys(previous)
        .filter((name) => !Object.hasOwn(values, name))
        .map((name) => ({ characterId, name, value: null }))
      const structured: string[] = []
      for (const [name, value] of Object.entries(values)) {
        if (Object.hasOwn(previous, name) && JSON.stringify(previous[name]) === JSON.stringify(value)) continue
        if (typeof value !== 'string') structured.push(name)
        changes.push({ characterId, name, value: typeof value === 'string' ? value : JSON.stringify(value) })
      }
      if (!changes.length) return chat
      const next = this.updateMany(chat, changes)
      if (structured.length) {
        const mark = this.db.prepare('INSERT INTO variable_json(chat_id,anchor,actor,name) VALUES(?,?,?,?)')
        for (const name of structured) mark.run(chat.id, chat.leaf ?? 0, characterId ?? '', name)
      }
      return next
    })
  }

  begin(chat: ChatCursor) {
    return new VariableTurn(this.read(chat), scopedReader(this.db, chat))
  }

  update(chat: ChatCursor, input: VariableChange | VariableSettings) {
    if ('name' in input) return this.updateMany(chat, [input])
    return transaction(this.db, () => {
      const next = this.advance(chat)
      const { macros, tools } = variableSettings.parse(input)
      this.db
        .prepare(`INSERT INTO variable_settings VALUES(?,?,?) ON CONFLICT(chat_id)
        DO UPDATE SET macros=excluded.macros,tools=excluded.tools`)
        .run(chat.id, Number(macros), Number(tools))
      return next
    })
  }

  // A batch is one branch edit. Resolve the path and publish its revision only once.
  updateMany(chat: ChatCursor, changes: readonly VariableChange[]) {
    if (!changes.length) throw new DomainError('INVALID_VARIABLE')
    return transaction(this.db, () => {
      const next = this.advance(chat)
      const turn = this.begin(chat)
      const entries = changes.map((raw) => {
        const entry = variableChange.parse(raw)
        if (
          entry.characterId &&
          !this.db
            .prepare(`SELECT 1 FROM chat_participants
            WHERE chat_id=? AND character_id=? AND controller='ai'`)
            .get(chat.id, entry.characterId)
        )
          throw new DomainError('INVALID_VARIABLE')
        turn.apply(entry)
        return entry
      })
      this.record(chat, entries, false)
      return next
    })
  }

  // The caller owns the turn transaction. Continuations and edits merge changes at the same message.
  record(chat: ChatCursor, entries: VariableChange[], generated = true) {
    const write = this.db.prepare(`INSERT INTO variable_changes(chat_id,message_id,character_id,name,value,generated)
      VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value,generated=excluded.generated`)
    for (const entry of entries)
      write.run(chat.id, chat.leaf, entry.characterId, entry.name, entry.value, Number(generated))
  }
}
