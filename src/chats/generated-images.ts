import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  type GeneratedImage,
  type GeneratedRound,
  generatedEntry,
  generatedRound,
  type ImagePreview,
  maxGeneratedRounds,
} from '../../shared/generated-images.ts'
import { imagePrefix } from '../../shared/images.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { segmentPaths, segments } from './branch-path.ts'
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

// A character has a different participant ID in each chat. Only walk chats that have images.
const characterSegments = segmentPaths(`m.id=c.active_leaf_id
  AND c.id IN (SELECT chat_id FROM chat_participants WHERE character_id=$character AND controller='ai')
  AND EXISTS (SELECT 1 FROM generated_images WHERE chat_id=c.id AND plugin_id=$plugin)`)

const onBranch = `(g.anchor_id IS NULL OR EXISTS(
    SELECT 1 FROM selected WHERE owner_id=g.chat_id AND g.anchor_id BETWEEN first_id AND last_id))
  AND (g.message_id IS NULL OR (m.excluded=0 AND m.kind<>'comment'))`

function header(row: Record<string, SQLOutputValue>) {
  return {
    id: String(row.id),
    anchorId: row.anchor_id === null ? null : Number(row.anchor_id),
    ...(row.message_id !== null && { messageId: Number(row.message_id) }),
    pluginId: String(row.plugin_id),
    actionId: String(row.action_id),
    createdAt: Number(row.created_at),
    index: Number(row.selected),
  }
}

function read(row: Record<string, SQLOutputValue>): GeneratedImage {
  return { ...header(row), rounds: JSON.parse(String(row.rounds)) }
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
        AND ${onBranch}
      ORDER BY g.anchor_id,g.created_at,g.rowid`)
      .all(path)
      .map(read)
  }

  // Resolve only the selected display metadata within a loaded range. No prompt or override crosses this boundary.
  page(chat: ChatCursor, from: number, before?: number): ImagePreview[] {
    const path = this.path(chat)
    if (!path) throw new DomainError('CHAT_NOT_FOUND')
    return this.db
      .prepare(`${segments}
      SELECT g.id,g.anchor_id,g.message_id,g.plugin_id,g.action_id,g.created_at,g.selected,
        json_array_length(g.rounds) AS count,
        json_extract(g.rounds,'$['||g.selected||'].result.images') AS images,
        json_extract(g.rounds,'$['||g.selected||'].origin') AS origin,
        json_extract(g.rounds,'$['||g.selected||'].options.actor') AS actor,
        json_extract(g.rounds,'$['||g.selected||'].options.avatars') AS avatars,
        json_extract(g.rounds,'$['||g.selected||'].result.background') AS background
      FROM generated_images g LEFT JOIN messages m ON g.anchor_id=m.id
      WHERE g.chat_id=$chat AND ((g.anchor_id >= $from AND g.anchor_id<$before) OR ($from=0 AND g.anchor_id IS NULL))
        AND ${onBranch}
      ORDER BY g.anchor_id,g.created_at,g.rowid`)
      .all({ ...path, from, before: before ?? Number.MAX_SAFE_INTEGER })
      .map((row) => ({
        ...header(row),
        count: Number(row.count),
        images: JSON.parse(String(row.images)),
        ...(row.origin !== null && { origin: String(row.origin) }),
        ...(row.actor !== null && { actor: String(row.actor) }),
        avatars: !!row.avatars,
        background: !!row.background,
      }))
  }

  // Prompt hooks need only the selected round, not every redraw, image or plugin override.
  descriptions(chat: ChatCursor, plugin: string) {
    return this.db
      .prepare(`${segments}
      SELECT json_extract(g.rounds,'$['||g.selected||'].value') AS value,
        json_extract(g.rounds,'$['||g.selected||'].result.generationText') AS generationText,
        json_extract(g.rounds,'$['||g.selected||'].options.actor') AS actor,
        json_extract(g.rounds,'$['||g.selected||'].origin') AS origin
      FROM generated_images g JOIN chats c ON c.id=g.chat_id AND c.world_id=$world AND c.revision=$revision
      LEFT JOIN messages m ON m.id=g.anchor_id
      WHERE g.chat_id=$chat AND g.plugin_id=$plugin AND ${onBranch}
      ORDER BY g.created_at,g.rowid`)
      .all({ chat: chat.id, world: chat.worldId, leaf: chat.leaf, revision: chat.revision, plugin })
  }

  gallery(chat: ChatCursor, character: string, plugin: string, limit: number, after?: number) {
    // Page by image group so a redraw does not move existing pages or split a group.
    return this.db
      .prepare(`${characterSegments}
      SELECT g.rowid AS id,g.rounds,p.id AS actor FROM chat_participants p
      JOIN chats c ON c.id=p.chat_id
      JOIN generated_images g ON g.chat_id=p.chat_id
      LEFT JOIN messages m ON m.id=g.anchor_id
      WHERE c.world_id=$world AND p.character_id=$character AND p.controller='ai'
        AND g.plugin_id=$plugin AND g.rowid<$before AND ${onBranch}
        AND EXISTS(SELECT 1 FROM json_each(g.rounds) r WHERE r.value->>'$.options.actor'=p.id)
      ORDER BY g.rowid DESC LIMIT $limit`)
      .all({ world: chat.worldId, character, plugin, limit, before: after ?? Number.MAX_SAFE_INTEGER })
      .map((row) => ({
        id: Number(row.id),
        rounds: (JSON.parse(String(row.rounds)) as GeneratedRound[]).filter(
          (round) => round.options.actor === row.actor,
        ),
      }))
  }

  forMessage(chat: ChatCursor, message: number) {
    const row = this.db.prepare('SELECT * FROM generated_images WHERE chat_id=? AND message_id=?').get(chat.id, message)
    return row && this.visible(chat, message, message) ? read(row) : undefined
  }

  find(chat: ChatCursor, id: string) {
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
