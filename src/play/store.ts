import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { segments } from '../chats/branch-path.ts'
import { invalidateHistory } from '../chats/history-effects.ts'
import { extendReply, localReply, type Reply, readSteps } from '../chats/message.ts'
import type { MessageWriter } from '../chats/message-writer.ts'
import type { ParticipantStore } from '../chats/participant-store.ts'
import type { ChatCursor } from '../chats/store.ts'
import type { ChatChange, HookBus } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { chatMacros } from '../macros/chat.ts'
import { transaction } from '../storage/database.ts'
import { worldRules } from '../worlds/world.ts'
import { locate, type Selection } from './floors.ts'
import { checkpointName, type ManualLine, manualLine, summaryText } from './schema.ts'

type Advance = (chat: ChatCursor, leaf: number | null, change: ChatChange, messageId?: number) => ChatCursor

export class PlayStore {
  private db: DatabaseSync
  private participants: ParticipantStore
  private advance: Advance
  private readonly writer: MessageWriter
  private readonly hooks: HookBus
  constructor(
    db: DatabaseSync,
    participants: ParticipantStore,
    writer: MessageWriter,
    advance: Advance,
    hooks: HookBus,
  ) {
    this.hooks = hooks
    this.db = db
    this.participants = participants
    this.writer = writer
    this.advance = advance
  }

  // Save a manual line separately only on explicit request.
  // Generated replies go through saveRound so a failed round rolls back as a unit.
  append(chat: ChatCursor, raw: ManualLine, expanded = false) {
    const line = manualLine.parse(raw)
    return transaction(this.db, () => {
      const cast = this.participants.summary(chat)
      const actor =
        line.kind === 'player'
          ? cast.find((p) => p.controller === 'human')
          : line.kind === 'character'
            ? cast.find((p) => p.controller === 'ai' && p.id === line.target)
            : undefined
      if (line.kind === 'character' && !actor) throw new DomainError('INVALID_ACTOR')
      const name =
        actor?.data.name ?? (line.kind === 'narrator' ? 'Narrator' : line.kind === 'comment' ? 'Comment' : null)
      const shared = { speaker: actor, kind: line.kind, name: name ?? undefined }
      const source =
        line.kind === 'comment'
          ? line.text
          : this.hooks.snapshot().message({
              worldId: chat.worldId,
              chatId: chat.id,
              characterId: actor?.characterId ?? null,
              kind: line.kind,
              text: line.text,
              ...(line.kind === 'player' && line.images && { images: Object.freeze([...line.images]) }),
              preview: false,
            })
      const text =
        expanded || line.kind === 'comment'
          ? source
          : chatMacros(this.db, chat).message(source, line.kind === 'player' ? 'user' : 'assistant', actor?.id)
      if (
        !text.trim() &&
        !(line.kind === 'player' && (line.images?.length || line.files?.some((file) => !file.excluded)))
      )
        throw new DomainError('EMPTY_MESSAGE')
      const original = source !== text ? source : undefined
      const id = this.writer.save(
        chat,
        chat.leaf,
        line.kind === 'player'
          ? {
              ...shared,
              original,
              role: 'user',
              text,
              images: line.images,
              metadata: line.files && { nobot_files: line.files },
              time: Date.now(),
            }
          : { ...shared, original, role: 'assistant', steps: [localReply(text)] },
      )
      return { cursor: this.advance(chat, id, 'appended', id) }
    })
  }

  visibility(chat: ChatCursor, target: number | Selection, excluded: boolean) {
    return transaction(this.db, () => {
      // A range is always on one path. The earliest actual change covers all its affected descendants.
      const ids = typeof target === 'number' ? [target] : locate(this.db, chat, target)
      const args = { chat: chat.id, ids: JSON.stringify(ids), excluded: Number(excluded) }
      const result = this.db
        .prepare(`SELECT count(*) n,min(id) FILTER (WHERE excluded<>$excluded) root FROM messages
          WHERE chat_id=$chat AND kind<>'comment' AND id IN (SELECT value FROM json_each($ids))
          AND ($excluded OR content<>'' OR EXISTS (SELECT 1 FROM message_images i WHERE i.message_id=messages.id)
            OR EXISTS (SELECT 1 FROM message_metadata x CROSS JOIN json_each(x.data,'$.nobot_files') f
              WHERE x.message_id=messages.id AND coalesce(f.value->>'excluded',0)=0))`)
        .get(args)
      if (result?.n !== ids.length) throw new DomainError('MESSAGE_UNAVAILABLE')
      if (typeof result.root === 'number') {
        this.db
          .prepare(`UPDATE messages SET excluded=$excluded WHERE chat_id=$chat AND excluded<>$excluded
          AND id IN (SELECT value FROM json_each($ids))`)
          .run(args)
        invalidateHistory(this.db, chat.id, { kind: 'edit', id: result.root })
      }
      return this.advance(chat, chat.leaf, 'visibility', ids.length === 1 ? ids[0] : undefined)
    })
  }

  // Follow the active branch back to the last visible player message when tracking speakers.
  // Skip private comments and hidden lines.
  conversation(chat: ChatCursor, pooled: boolean) {
    const rows = this.db
      .prepare(`WITH RECURSIVE recent(id,parent_id,role,speaker_id,excluded) AS (
        SELECT id,parent_id,role,speaker_id,excluded FROM messages WHERE chat_id=$chat AND id=$leaf
        UNION ALL
        SELECT m.id,m.parent_id,m.role,m.speaker_id,m.excluded FROM recent r JOIN messages m ON m.id=r.parent_id
          WHERE m.chat_id=$chat AND (r.excluded OR ($pool AND r.role<>'user'))
      ) SELECT r.role,r.speaker_id,CASE WHEN $pool=0 THEN m.content END AS content
        FROM recent r CROSS JOIN messages m ON m.id=r.id WHERE r.excluded=0 ORDER BY r.id DESC`)
      .all({ chat: chat.id, leaf: chat.leaf, pool: Number(pooled) })
    const last = rows[0]
    return {
      hasMessage: !!last,
      speaker: last?.role === 'assistant' && last.speaker_id ? String(last.speaker_id) : null,
      text: String(last?.content ?? ''),
      spoken: new Set(
        rows.flatMap((row) => (row.role === 'assistant' && row.speaker_id ? [String(row.speaker_id)] : [])),
      ),
    }
  }

  continuation(chat: ChatCursor) {
    const row = this.db
      .prepare(`SELECT m.speaker_id FROM messages m JOIN chats c ON c.id=m.chat_id
      WHERE m.chat_id=? AND c.world_id=? AND m.id=? AND m.role='assistant'
      AND m.excluded=0 AND m.kind IN ('dialogue','character')
      AND NOT EXISTS(SELECT 1 FROM messages child WHERE child.chat_id=m.chat_id AND child.parent_id=m.id)`)
      .get(chat.id, chat.worldId, chat.leaf)
    if (!row) throw new DomainError('INVALID_CONTINUATION')
    return row.speaker_id ? String(row.speaker_id) : null
  }

  extend(chat: ChatCursor, reply: Reply) {
    return transaction(this.db, () => {
      if (this.continuation(chat) !== (reply.speaker?.id ?? null))
        throw new DomainError('CONTINUATION_SPEAKER_MISMATCH')
      const old = this.db
        .prepare(`SELECT r.transcript,s.original,m.content FROM reply_steps r JOIN messages m ON m.id=r.message_id
        LEFT JOIN message_sources s ON s.message_id=m.id WHERE m.id=?`)
        .get(chat.leaf)
      const packed = extendReply(readSteps(old?.transcript), reply.steps, reply.separator)
      this.db.prepare('UPDATE messages SET content=? WHERE chat_id=? AND id=?').run(packed.text, chat.id, chat.leaf)
      invalidateHistory(this.db, chat.id, { kind: 'continue', id: chat.leaf! })
      if (old && (old.original != null || reply.original !== undefined)) {
        const source =
          String(old.original ?? old.content) +
          (reply.original === undefined
            ? packed.text.slice(String(old.content).length)
            : (String(old.content).endsWith(' ') ? '' : (reply.separator ?? '')) + reply.original)
        if (source.length > 80000) throw new DomainError('CONTINUATION_TOO_LONG')
        this.writer.updateSource(chat.leaf!, source)
      }
      const next = this.advance(chat, chat.leaf, 'extended', chat.leaf ?? undefined)
      this.db
        .prepare('UPDATE reply_steps SET transcript=?,info=? WHERE message_id=?')
        .run(packed.transcript, packed.info, chat.leaf)
      return next
    })
  }

  // Anchor each summary to the message where the player accepted it to avoid revealing future events.
  summary(chat: ChatCursor) {
    const row = this.db
      .prepare(`${segments} SELECT message_id,text,updated_at,
        EXISTS(SELECT 1 FROM summary_reviews WHERE message_id=s.message_id) AS pending
        FROM story_summaries s
      WHERE chat_id=$chat AND message_id<=$leaf AND EXISTS(
        SELECT 1 FROM selected WHERE s.message_id BETWEEN first_id AND last_id)
      ORDER BY message_id DESC LIMIT 1`)
      .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf })
    return row?.text
      ? {
          messageId: Number(row.message_id),
          text: String(row.text),
          updatedAt: Number(row.updated_at),
          ...(row.pending === 1 && { needsReview: true }),
        }
      : null
  }

  saveSummary(chat: ChatCursor, text: string | null) {
    const value = summaryText.parse(text)
    return transaction(this.db, () => {
      if (!chat.leaf) throw new DomainError('NOTHING_TO_SUMMARIZE')
      const next = this.advance(chat, chat.leaf, 'summary')
      this.db
        .prepare(`INSERT INTO story_summaries VALUES(?,?,?,?)
        ON CONFLICT(message_id) DO UPDATE SET text=excluded.text,updated_at=excluded.updated_at`)
        .run(chat.id, chat.leaf, value, Date.now())
      this.db.prepare('DELETE FROM summary_reviews WHERE message_id=?').run(chat.leaf)
      return next
    })
  }

  private requireTavern(chat: ChatCursor) {
    if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
    const row = this.db.prepare('SELECT revision FROM chats WHERE world_id=? AND id=?').get(chat.worldId, chat.id)
    if (row?.revision !== chat.revision) throw new Conflict('CHAT_REVISION_CONFLICT')
  }

  checkpoints(chat: ChatCursor) {
    this.requireTavern(chat)
    return this.db
      .prepare(`SELECT p.id,p.name,p.message_id AS messageId,p.updated_at AS updatedAt,
      substr(m.content,1,100) AS preview FROM checkpoints p JOIN messages m ON p.message_id=m.id
      WHERE p.chat_id=? ORDER BY p.updated_at DESC,p.id`)
      .all(chat.id)
  }

  // A checkpoint points to a message on the active path. Restoring it leaves later branches intact.
  mark(chat: ChatCursor, name: string, messageId = chat.leaf, replace?: string) {
    return transaction(this.db, () => {
      this.requireTavern(chat)
      const title = checkpointName.parse(name)
      if (
        !messageId ||
        !this.db
          .prepare(`${segments} SELECT 1 FROM messages m
        WHERE m.chat_id=$chat AND m.id=$id AND (
          EXISTS(SELECT 1 FROM selected WHERE m.id BETWEEN first_id AND last_id)
          OR EXISTS(SELECT 1 FROM checkpoints WHERE id=$replace AND chat_id=$chat AND message_id=$id)
        )`)
          .get({ chat: chat.id, leaf: chat.leaf, world: chat.worldId, id: messageId, replace: replace ?? null })
      )
        throw new DomainError('MESSAGE_OFF_PATH')
      const id = replace ?? randomUUID()
      const changed = replace
        ? this.db
            .prepare('UPDATE OR IGNORE checkpoints SET name=?,message_id=?,updated_at=? WHERE chat_id=? AND id=?')
            .run(title, messageId, Date.now(), chat.id, id)
        : this.db
            .prepare('INSERT OR IGNORE INTO checkpoints VALUES(?,?,?,?,?)')
            .run(id, chat.id, messageId, title, Date.now())
      if (!changed.changes) throw new Conflict('CHECKPOINT_CONFLICT')
      return { id, cursor: this.advance(chat, chat.leaf, 'checkpoint', messageId) }
    })
  }

  open(chat: ChatCursor, id: string) {
    return transaction(this.db, () => {
      this.requireTavern(chat)
      const row = this.db.prepare('SELECT message_id FROM checkpoints WHERE id=? AND chat_id=?').get(id, chat.id)
      if (!row) throw new DomainError('CHECKPOINT_NOT_FOUND')
      return this.advance(chat, Number(row.message_id), 'checkpointOpened')
    })
  }

  forget(chat: ChatCursor, id: string) {
    return transaction(this.db, () => {
      this.requireTavern(chat)
      if (!this.db.prepare('DELETE FROM checkpoints WHERE id=? AND chat_id=?').run(id, chat.id).changes)
        throw new DomainError('CHECKPOINT_NOT_FOUND')
      return this.advance(chat, chat.leaf, 'checkpoint')
    })
  }
}
