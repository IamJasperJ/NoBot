import type { DatabaseSync } from 'node:sqlite'
import type { JsonValue } from '../../shared/variables.ts'
import { transaction } from '../storage/database.ts'
import { branchRanges, segments, visiblePathCount } from './branch-path.ts'
import type { ChatCursor } from './store.ts'
import type { Timeline } from './timeline.ts'

// Derived records belong to the original branch. Copies and restored chats start without them.
export const contextRecordSchema = `
  CREATE TABLE IF NOT EXISTS plugin_context_records (
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    previous_id INTEGER,
    plugin TEXT NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data)),
    PRIMARY KEY(chat_id,message_id,plugin),
    FOREIGN KEY(chat_id,message_id) REFERENCES messages(chat_id,id) ON DELETE CASCADE,
    FOREIGN KEY(chat_id,previous_id,plugin) REFERENCES plugin_context_records(chat_id,message_id,plugin) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS plugin_context_by_owner ON plugin_context_records(chat_id,plugin,message_id);
  CREATE INDEX IF NOT EXISTS plugin_context_by_parent ON plugin_context_records(chat_id,previous_id,plugin);
`

export class ContextRecords {
  private readonly db: DatabaseSync
  private readonly timeline: Timeline
  private readonly advance: (chat: ChatCursor) => ChatCursor
  private readonly lookup

  constructor(db: DatabaseSync, timeline: Timeline, advance: (chat: ChatCursor) => ChatCursor) {
    this.db = db
    this.timeline = timeline
    this.advance = advance
    // Seek the newest anchor in each segment, then count only the uncovered visible suffix.
    this.lookup = db.prepare(`${segments}
      SELECT r.message_id,r.data,(
        SELECT count(*) FROM selected s CROSS JOIN messages m
        WHERE m.chat_id=$chat AND m.excluded=0 AND m.id BETWEEN max(s.first_id,r.message_id+1) AND s.last_id
      ) AS remaining FROM plugin_context_records r
      WHERE r.chat_id=$chat AND r.plugin=$plugin AND r.message_id=(
        SELECT max((SELECT max(message_id) FROM plugin_context_records
          WHERE chat_id=$chat AND plugin=$plugin AND message_id BETWEEN s.first_id AND min(s.last_id,$bound)))
        FROM selected s
      )`)
  }

  latest(chat: ChatCursor, plugin: string, before?: number) {
    if (chat.leaf === null) return null
    const row = this.lookup.get({
      world: chat.worldId,
      chat: chat.id,
      leaf: chat.leaf,
      plugin,
      bound: before === undefined ? chat.leaf : before - 1,
    })
    if (!row) return null
    return {
      through: Number(row.message_id),
      data: JSON.parse(String(row.data)) as JsonValue,
      remaining: Number(row.remaining),
    }
  }

  // Read forward from the checkpoint. Never transfer the whole backlog just to get its first page.
  page(chat: ChatCursor, plugin: string, limit: number) {
    const current = this.latest(chat, plugin)
    const total = visiblePathCount(this.db, chat)
    const after = current?.through ?? 0
    const messages = []
    const query = this.db.prepare(`SELECT id,role,speaker_name AS name,content AS text,kind,
      (EXISTS(SELECT 1 FROM message_images WHERE message_id=m.id)
       OR EXISTS(SELECT 1 FROM message_metadata WHERE message_id=m.id AND json_array_length(data,'$.nobot_files')>0)
      ) AS attachments FROM messages m
      WHERE chat_id=? AND excluded=0 AND kind<>'comment' AND id BETWEEN ? AND ? ORDER BY id LIMIT ?`)
    let capacity = 512000
    outer: for (const { first, last } of branchRanges(this.db, chat)) {
      if (last <= after) continue
      for (const row of query.iterate(chat.id, Math.max(first, after + 1), last, limit - messages.length)) {
        capacity -= String(row.text).length
        if (capacity < 0) break outer
        messages.push(row)
        if (messages.length === limit) break outer
      }
    }
    return { current, total, rows: messages, hasPrevious: !!current && !!this.latest(chat, plugin, after) }
  }

  write(chat: ChatCursor, plugin: string, through: number, data: JsonValue) {
    return transaction(this.db, () => {
      this.timeline.publicAnchors(chat, [through])
      const next = this.advance(chat)
      // Replacing a shared ancestor also retires any cached result derived from its old contents.
      this.db
        .prepare('DELETE FROM plugin_context_records WHERE chat_id=? AND message_id=? AND plugin=?')
        .run(chat.id, through, plugin)
      if (data !== null) {
        const previous = this.latest(chat, plugin, through)
        this.db
          .prepare('INSERT INTO plugin_context_records(chat_id,message_id,previous_id,plugin,data) VALUES(?,?,?,?,?)')
          .run(chat.id, through, previous?.through ?? null, plugin, JSON.stringify(data))
      }
      return next
    })
  }
}
