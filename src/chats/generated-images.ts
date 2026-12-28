import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  type GeneratedImage,
  type GeneratedRound,
  generatedEntry,
  generatedRound,
  maxGeneratedRounds,
} from '../../shared/generated-images.ts'
import { imagePrefix } from '../../shared/images.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { segments } from './branch-path.ts'
import type { ChatCursor } from './store.ts'

// Generated-image records do not occupy message nodes. Message images are bound to their target; standalone images are positioned using anchors only.
export const generatedImageSchema = `
CREATE TABLE IF NOT EXISTS generated_images (
  id TEXT PRIMARY KEY,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  anchor_id INTEGER,
  message_id INTEGER UNIQUE CHECK(message_id IS NULL OR message_id IS anchor_id),
  plugin_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rounds TEXT NOT NULL CHECK(json_valid(rounds) AND json_array_length(rounds) BETWEEN 1 AND ${maxGeneratedRounds}),
  selected INTEGER NOT NULL CHECK(selected >= 0 AND selected < json_array_length(rounds)),
  FOREIGN KEY(chat_id,anchor_id) REFERENCES messages(chat_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS generated_images_by_chat ON generated_images(chat_id,anchor_id,created_at);
`

function read(row: Record<string, SQLOutputValue>): GeneratedImage {
  return {
    id: String(row.id),
    anchorId: row.anchor_id === null ? null : Number(row.anchor_id),
    ...(row.message_id !== null && { messageId: Number(row.message_id) }),
    pluginId: String(row.plugin_id),
    actionId: String(row.action_id),
    createdAt: Number(row.created_at),
    rounds: JSON.parse(String(row.rounds)),
    index: Number(row.selected),
  }
}

export class GeneratedImages {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  // Messages may have been added or the branch may have changed while image generation was in progress. Validate the actual path instead of relying on the revision at request time.
  private path(chat: ChatCursor) {
    const row = this.db.prepare('SELECT active_leaf_id FROM chats WHERE id=? AND world_id=?').get(chat.id, chat.worldId)
    return row && { chat: chat.id, world: chat.worldId, leaf: row.active_leaf_id ?? null }
  }

  visible(chat: ChatCursor, anchorId: number | null, messageId?: number) {
    if (messageId !== undefined && messageId !== anchorId) return false
    const path = this.path(chat)
    if (!path) return false
    return (
      anchorId === null ||
      !!this.db
        .prepare(`${segments}
      SELECT 1 FROM messages m WHERE m.chat_id=$chat AND m.id=$anchor
        AND EXISTS(SELECT 1 FROM selected WHERE m.id BETWEEN first_id AND last_id)
        AND ($standalone OR (m.excluded=0 AND m.kind<>'comment'))`)
        .get({ ...path, anchor: anchorId, standalone: Number(messageId === undefined) })
    )
  }

  list(chat: ChatCursor) {
    const path = this.path(chat)
    if (!path) throw new DomainError('CHAT_NOT_FOUND')
    return this.db
      .prepare(`${segments}
      SELECT g.* FROM generated_images g LEFT JOIN messages m ON g.anchor_id=m.id
      WHERE g.chat_id=$chat
        AND (g.anchor_id IS NULL OR EXISTS(SELECT 1 FROM selected WHERE g.anchor_id BETWEEN first_id AND last_id))
        AND (g.message_id IS NULL OR (m.excluded=0 AND m.kind<>'comment'))
      ORDER BY g.anchor_id,g.created_at,g.rowid`)
      .all(path)
      .map(read)
  }

  private find(chat: ChatCursor, id: string) {
    const row = this.db.prepare('SELECT * FROM generated_images WHERE chat_id=? AND id=?').get(chat.id, id)
    if (!row) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    const record = read(row)
    if (!this.visible(chat, record.anchorId, record.messageId)) throw new DomainError('MESSAGE_NOT_FOUND')
    return record
  }

  append(chat: ChatCursor, entry: Omit<GeneratedImage, 'rounds' | 'index'>, round: GeneratedRound): GeneratedImage {
    const { id, anchorId, messageId, pluginId, actionId, createdAt } = generatedEntry.parse(entry)
    const next = generatedRound.parse(round)
    return transaction(this.db, () => {
      if (!this.visible(chat, anchorId, messageId)) throw new DomainError('MESSAGE_NOT_FOUND')
      const exists = this.db.prepare('SELECT 1 FROM images WHERE id=?')
      for (const url of next.result.images) {
        if (!exists.get(url.slice(imagePrefix.length))) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
      }
      const row = this.db
        .prepare('SELECT * FROM generated_images WHERE id=? OR message_id=?')
        .get(id, messageId ?? null)
      if (!row) {
        this.db
          .prepare(`INSERT INTO generated_images
          (id,chat_id,anchor_id,message_id,plugin_id,action_id,created_at,rounds,selected)
          VALUES(?,?,?,?,?,?,?,?,0)`)
          .run(id, chat.id, anchorId, messageId ?? null, pluginId, actionId, createdAt, JSON.stringify([next]))
        return { ...entry, rounds: [next], index: 0 }
      }
      if (
        row.id !== id ||
        row.chat_id !== chat.id ||
        row.anchor_id !== anchorId ||
        row.message_id !== (messageId ?? null) ||
        row.plugin_id !== pluginId ||
        row.action_id !== actionId
      )
        throw new Conflict('CHAT_REVISION_CONFLICT')
      const record = read(row)
      const rounds = [...record.rounds, next].slice(-maxGeneratedRounds)
      const index = rounds.length - 1
      this.db
        .prepare('UPDATE generated_images SET rounds=?,selected=? WHERE id=?')
        .run(JSON.stringify(rounds), index, id)
      return { ...record, rounds, index }
    })
  }

  select(chat: ChatCursor, id: string, index: number) {
    return transaction(this.db, () => {
      const record = this.find(chat, id)
      if (!Number.isInteger(index) || !record.rounds[index]) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
      this.db.prepare('UPDATE generated_images SET selected=? WHERE id=?').run(index, id)
      return { ...record, index }
    })
  }

  remove(chat: ChatCursor, id: string) {
    return transaction(this.db, () => {
      this.find(chat, id)
      this.db.prepare('DELETE FROM generated_images WHERE id=?').run(id)
      return { ok: true }
    })
  }
}
