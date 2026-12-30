import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { isJsonValue, type JsonValue } from '../../shared/variables.ts'
import { DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { segments } from './branch-path.ts'
import type { ChatCursor } from './store.ts'

// Keep the oldest value within one version, including a missing value before the first write.
// Later versions share that value until the next change or deletion.
const archive = (message: string) => `INSERT INTO version_metadata(message_id,version,data)
  SELECT m.id,v.id,x.data FROM messages m LEFT JOIN message_metadata x ON x.message_id=m.id
  JOIN chat_versions v ON v.id=(SELECT max(id) FROM chat_versions WHERE chat_id=m.chat_id)
  WHERE m.id=${message} AND m.id<=v.cutoff ON CONFLICT DO NOTHING;`

// Imported extension data stays separate from model transcripts, installed code and authorization.
export const metadataSchema = `
 CREATE TABLE IF NOT EXISTS chat_injections(
   chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
   data TEXT NOT NULL CHECK(json_valid(data) AND json_type(data)='object')
 ) STRICT;
 CREATE TABLE IF NOT EXISTS message_metadata(
   message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
   data TEXT NOT NULL CHECK(json_valid(data) AND json_type(data)='object')
 ) STRICT;
 CREATE TABLE IF NOT EXISTS version_metadata(
   message_id INTEGER NOT NULL,
   version INTEGER NOT NULL REFERENCES chat_versions(id) ON DELETE CASCADE,
   data TEXT CHECK(data IS NULL OR json_valid(data)),
   PRIMARY KEY(message_id,version)
 ) STRICT, WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS metadata_by_version ON version_metadata(version);
 CREATE TRIGGER IF NOT EXISTS archive_message_metadata BEFORE DELETE ON messages
 WHEN EXISTS(SELECT 1 FROM message_metadata WHERE message_id=OLD.id)
 BEGIN ${archive('OLD.id')} END;
`
export type Fields = Record<string, JsonValue>
export type MessageMetadata = {
  extra?: Fields
  reasoning?: string
  reasoning_duration?: number
  gen_started?: string | number
  gen_finished?: string | number
  swipe?: Fields
}

export const fields = z.custom<Fields>(
  (v) => !!v && !Array.isArray(v) && typeof v === 'object' && isJsonValue(v) && JSON.stringify(v).length <= 131072,
)
export const writableExtra = fields.refine(
  (v) =>
    !Object.hasOwn(v, 'tool_invocations') &&
    !Object.hasOwn(v, 'uses_system_ui') &&
    !['system', 'comment', 'narrator'].includes(String(v.type)),
)
export function decodeMetadata(raw: unknown): MessageMetadata | undefined {
  return typeof raw === 'string' ? JSON.parse(raw) : undefined
}
export function messageFields(metadata: MessageMetadata | undefined) {
  if (!metadata) return
  const { swipe: _, ...fields } = metadata
  return fields
}
export function swipeFields(metadata: MessageMetadata | undefined) {
  if (!metadata) return {}
  const { swipe, ...fields } = metadata
  return swipe ?? fields
}
export class ChatMetadata {
  private readonly db: DatabaseSync
  private readonly advance: (chat: ChatCursor) => ChatCursor
  constructor(db: DatabaseSync, advance: (chat: ChatCursor) => ChatCursor) {
    this.db = db
    this.advance = advance
  }
  injections(chat: ChatCursor): Fields {
    const row = this.db
      .prepare('SELECT i.data FROM chat_injections i JOIN chats c ON c.id=i.chat_id WHERE c.world_id=? AND c.id=?')
      .get(chat.worldId, chat.id)
    return row ? JSON.parse(String(row.data)) : {}
  }
  replaceInjections(chat: ChatCursor, values: Fields) {
    const entries = fields.parse(values)
    return transaction(this.db, () => {
      const next = this.advance(chat)
      if (!Object.keys(entries).length) this.db.prepare('DELETE FROM chat_injections WHERE chat_id=?').run(chat.id)
      else
        this.db
          .prepare('INSERT INTO chat_injections VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET data=excluded.data')
          .run(chat.id, JSON.stringify(entries))
      return next
    })
  }
  // Only writable, visible nodes on the current path may be patched. Never rerun their text macros.
  replaceExtra(chat: ChatCursor, id: number, extra: Fields) {
    return transaction(this.db, () => {
      const row = this.db
        .prepare(`${segments} SELECT x.data FROM messages m LEFT JOIN message_metadata x ON x.message_id=m.id
       WHERE m.chat_id=$chat AND m.id=$id AND m.excluded=0 AND m.kind<>'comment'
       AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)`)
        .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, id })
      if (!row) throw new DomainError('MESSAGE_NOT_FOUND')
      this.db.prepare(archive('?')).run(id)
      const data = decodeMetadata(row.data) ?? {}
      data.extra = writableExtra.parse(extra)
      if (data.swipe) data.swipe.extra = data.extra
      const next = this.advance(chat)
      this.db
        .prepare('INSERT INTO message_metadata VALUES(?,?) ON CONFLICT(message_id) DO UPDATE SET data=excluded.data')
        .run(id, JSON.stringify(data))
      return next
    })
  }
}
