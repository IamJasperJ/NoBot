import type { DatabaseSync } from 'node:sqlite'
import { DomainError } from '../i18n/index.ts'
import { worldRules } from '../worlds/world.ts'
import { segments } from './branch-path.ts'
import { invalidateHistory } from './history-effects.ts'
import { localReply, packReply } from './message.ts'
import type { MessageWriter } from './message-writer.ts'
import type { ChatParticipant } from './participant.ts'
import type { ChatCursor } from './store.ts'

type Opening = { speaker: ChatParticipant; text: string; source?: string }

export function saveOpening(
  db: DatabaseSync,
  writer: MessageWriter,
  chat: ChatCursor,
  parent: number | null,
  { speaker, text, source }: Opening,
  ensemble = false,
) {
  const id = writer.save(chat, parent, { role: 'assistant', speaker, steps: [localReply(text)] })
  if (source)
    db.prepare('INSERT INTO message_greetings(message_id,source,ensemble) VALUES(?,?,?)').run(
      id,
      source,
      Number(ensemble),
    )
  return id
}

export function savedOpenings(db: DatabaseSync, chat: ChatCursor, speaker: string) {
  const rows = db
    .prepare(`SELECT m.id,g.source FROM messages m JOIN message_greetings g ON g.message_id=m.id
    WHERE m.chat_id=? AND m.parent_id IS NULL AND m.speaker_id=? AND m.excluded=0 AND g.ensemble=0`)
    .all(chat.id, speaker)
  return new Map(rows.map((row) => [String(row.source), Number(row.id)]))
}

// 单条开场白可以切到平行剧情。线性世界和多人依次问候时，仅在剧情开始前原位切换。
export function openingAt(db: DatabaseSync, chat: ChatCursor, anchor: number) {
  const row = db
    .prepare(`${segments} SELECT m.speaker_id,g.source,g.ensemble FROM messages m
    JOIN message_greetings g ON g.message_id=m.id
    JOIN chat_participants p ON p.chat_id=m.chat_id AND p.id=m.speaker_id AND p.controller='ai'
    WHERE m.chat_id=$chat AND m.id=$anchor AND m.excluded=0
    AND EXISTS (SELECT 1 FROM selected WHERE $anchor BETWEEN first_id AND last_id)`)
    .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, anchor })
  if (!row) return
  const replace = !!row.ensemble || !worldRules(chat.worldId).allowBranches
  if (
    replace &&
    db
      .prepare(`SELECT 1 FROM messages m LEFT JOIN message_greetings g ON g.message_id=m.id
    LEFT JOIN reply_steps r ON r.message_id=m.id
    WHERE m.chat_id=? AND (g.message_id IS NULL OR m.edited_at IS NOT NULL OR r.info IS NOT NULL
      OR m.excluded OR m.id>?) LIMIT 1`)
      .get(chat.id, chat.leaf)
  )
    return
  return { speaker: String(row.speaker_id), source: String(row.source), replace }
}

export function replaceOpening(db: DatabaseSync, anchor: number, source: string, text: string) {
  const row = db.prepare('SELECT chat_id,content,created_at FROM messages WHERE id=?').get(anchor)
  if (!row) throw new DomainError('INVALID_GREETING')
  const { transcript } = packReply([localReply(text, Number(row.created_at))])
  db.prepare('UPDATE messages SET content=? WHERE id=?').run(text, anchor)
  if (text !== row.content) invalidateHistory(db, Number(row.chat_id), { kind: 'edit', id: anchor })
  db.prepare('UPDATE reply_steps SET transcript=? WHERE message_id=?').run(transcript, anchor)
  db.prepare('UPDATE message_greetings SET source=? WHERE message_id=?').run(source, anchor)
}
