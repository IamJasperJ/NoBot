import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { type PromptInjection, promptInjection } from '../../shared/generation.ts'
import type { FileChange, TextFile } from '../../shared/text-files.ts'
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
 CREATE TABLE IF NOT EXISTS chat_prompt_sets(
   chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
   entries TEXT NOT NULL CHECK(json_valid(entries) AND json_type(entries)='array'),
   ephemeral INTEGER NOT NULL CHECK(ephemeral IN (0,1))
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
export const savedPrompt = promptInjection
  .extend({ once: z.boolean().default(false) })
  .refine((p) => !!p.content.trim() && !['__proto__', 'prototype', 'constructor'].includes(p.id))
export type SavedPrompt = z.output<typeof savedPrompt>
export const savedPrompts = z
  .array(savedPrompt)
  .max(64)
  .refine(
    (entries) =>
      new Set(entries.map((p) => p.id)).size === entries.length &&
      entries.reduce((sum, p) => sum + p.content.length, 0) <= 64000,
  )
export type Fields = Record<string, JsonValue>
type MessageFields = {
  extra?: Fields
  reasoning?: string
  reasoning_duration?: number
  gen_started?: string | number
  gen_finished?: string | number
}
export type MessageMetadata = MessageFields & { swipe?: MessageFields; nobot_files?: TextFile[] }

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
// Only user-supplied public metadata is eligible. Never read a provider transcript here.
export function publicReasoning(data?: MessageMetadata) {
  const type = data?.extra?.reasoning_type ?? data?.swipe?.extra?.reasoning_type
  const text = data?.extra?.reasoning ?? data?.reasoning ?? data?.swipe?.extra?.reasoning ?? data?.swipe?.reasoning
  if (typeof text !== 'string' || !text || type === 'hidden') return
  return { text, edited: type === 'edited' || type === 'manual' }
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
  prompts(chat: ChatCursor): SavedPrompt[] {
    const row = this.db
      .prepare(
        'SELECT p.entries FROM chat_prompt_sets p JOIN chats c ON c.id=p.chat_id WHERE c.world_id=? AND p.chat_id=?',
      )
      .get(chat.worldId, chat.id)
    return row ? JSON.parse(String(row.entries)) : []
  }
  activePrompts(chat: ChatCursor): PromptInjection[] {
    return this.prompts(chat).map(({ once: _, ...prompt }) => ({ ...prompt, id: `injection/session/${prompt.id}` }))
  }
  private storePrompts(id: number, items: SavedPrompt[]) {
    if (!items.length) this.db.prepare('DELETE FROM chat_prompt_sets WHERE chat_id=?').run(id)
    else
      this.db
        .prepare(
          'INSERT INTO chat_prompt_sets VALUES (?,?,?) ON CONFLICT(chat_id) DO UPDATE SET entries=excluded.entries, ephemeral=excluded.ephemeral',
        )
        .run(id, JSON.stringify(items), Number(items.some((p) => p.once)))
  }
  // Called in the message commit transaction. Failed generations and previews leave the set intact.
  consumePrompts(chat: ChatCursor) {
    if (this.db.prepare('SELECT 1 FROM chat_prompt_sets WHERE chat_id=? AND ephemeral=1').get(chat.id)) {
      this.storePrompts(
        chat.id,
        this.prompts(chat).filter((p) => !p.once),
      )
    }
  }
  replacePrompts(chat: ChatCursor, items: SavedPrompt[], discardImported: readonly string[] = []) {
    const parsed = savedPrompts.parse(items)
    return transaction(this.db, () => {
      const pending = this.injections(chat)
      for (const id of discardImported) delete pending[id]
      if (parsed.some((p) => Object.hasOwn(pending, p.id))) throw new DomainError('INVALID_COMMAND_SEQUENCE')
      const next = discardImported.length ? this.replaceInjections(chat, pending) : this.advance(chat)
      this.storePrompts(chat.id, parsed)
      return next
    })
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
  private update<T>(chat: ChatCursor, id: number, write: (data: MessageMetadata, role: string) => T) {
    const row = this.db
      .prepare(`${segments} SELECT x.data,m.role FROM messages m LEFT JOIN message_metadata x ON x.message_id=m.id
       WHERE m.chat_id=$chat AND m.id=$id AND m.excluded=0 AND m.kind<>'comment'
       AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)`)
      .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, id })
    if (!row) throw new DomainError('MESSAGE_NOT_FOUND')
    const data = decodeMetadata(row.data) ?? {}
    const result = write(data, String(row.role))
    this.db.prepare(archive('?')).run(id)
    this.db
      .prepare('INSERT INTO message_metadata VALUES(?,?) ON CONFLICT(message_id) DO UPDATE SET data=excluded.data')
      .run(id, JSON.stringify(data))
    return result
  }

  file(chat: ChatCursor, id: number, index: number) {
    const row = this.db
      .prepare(`${segments} SELECT x.data FROM messages m JOIN message_metadata x ON x.message_id=m.id
        WHERE m.chat_id=$chat AND m.id=$id AND m.role='user'
        AND EXISTS(SELECT 1 FROM selected WHERE $id BETWEEN first_id AND last_id)`)
      .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, id })
    const file = decodeMetadata(row?.data)?.nobot_files?.[index]
    if (!file) throw new DomainError('TEXT_FILE_NOT_FOUND')
    return file
  }

  editFile(chat: ChatCursor, id: number, { index, action }: FileChange) {
    return this.update(chat, id, (data, role) => {
      const files = data.nobot_files
      const file = files?.[index]
      if (role !== 'user' || !files || !file) throw new DomainError('TEXT_FILE_NOT_FOUND')
      const included = !file.excluded
      if (action === 'remove') files.splice(index, 1)
      else file.excluded = action === 'exclude'
      if (!files.length) delete data.nobot_files
      if (
        !files.some((f) => !f.excluded) &&
        !this.db
          .prepare(
            'SELECT 1 FROM messages WHERE id=? AND (length(trim(content))>0 OR EXISTS(SELECT 1 FROM message_images WHERE message_id=messages.id))',
          )
          .get(id)
      )
        throw new DomainError('TEXT_FILE_REQUIRED')
      return included !== (action === 'include')
    })
  }

  // The caller owns the edit transaction, version and revision for both fields.
  editReasoning(chat: ChatCursor, id: number, value: string) {
    this.update(chat, id, (data, role) => {
      if (role !== 'assistant') throw new DomainError('INVALID_CHAT_REPLY')
      const apply = (target: MessageFields) => {
        const extra = { ...target.extra }
        if (value) {
          extra.reasoning = value
          extra.reasoning_type = 'edited'
          if (target.reasoning !== undefined) target.reasoning = value
        } else {
          delete extra.reasoning
          delete extra.reasoning_type
          delete extra.reasoning_duration
          delete target.reasoning
          delete target.reasoning_duration
        }
        target.extra = fields.parse(extra)
      }
      apply(data)
      if (data.swipe) apply(data.swipe)
    })
  }

  replaceExtra(chat: ChatCursor, id: number, extra: Fields) {
    return transaction(this.db, () => {
      this.update(chat, id, (data) => {
        data.extra = writableExtra.parse(extra)
        if (data.swipe) data.swipe.extra = data.extra
      })
      return this.advance(chat)
    })
  }
}
