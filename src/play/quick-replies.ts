import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Conflict, DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'
import { quickReplies } from './schema.ts'

// Chats copy templates so later edits to an account collection cannot affect existing conversations.
export const quickReplySchema = `
  CREATE TABLE IF NOT EXISTS quick_reply_sets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK(length(name) BETWEEN 1 AND 80),
    revision INTEGER NOT NULL CHECK(revision>0),
    size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 80),
    replies TEXT NOT NULL CHECK(json_valid(replies) AND json_array_length(replies)=size)
  ) STRICT;
`

export const replySetInput = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\r\n\0]+$/),
  replies: quickReplies.refine((items) => items.length > 0),
})
export type ReplySetInput = z.infer<typeof replySetInput>
export type ReplySet = ReplySetInput & { id: string; revision: number }
export type ReplySetSummary = Omit<ReplySet, 'replies'> & { size: number }

export class QuickReplyStore {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }

  list(): ReplySetSummary[] {
    return this.db
      .prepare('SELECT id,name,revision,size FROM quick_reply_sets ORDER BY name')
      .all()
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        revision: Number(row.revision),
        size: Number(row.size),
      }))
  }

  get(id: string): ReplySet {
    const row = this.db.prepare('SELECT name,replies,revision FROM quick_reply_sets WHERE id=?').get(id)
    if (!row) throw new DomainError('REPLY_SET_NOT_FOUND')
    return {
      id,
      revision: Number(row.revision),
      name: String(row.name),
      replies: quickReplies.parse(JSON.parse(String(row.replies))),
    }
  }

  save(input: ReplySetInput, previous?: Pick<ReplySet, 'id' | 'revision'>): ReplySet {
    const { name, replies } = replySetInput.parse(input)
    const id = previous?.id ?? randomUUID()
    const body = JSON.stringify(replies)
    return transaction(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM quick_reply_sets WHERE name=? AND id<>?').get(name, id))
        throw new Conflict('REPLY_SET_TAKEN')
      if (previous) {
        const result = this.db
          .prepare('UPDATE quick_reply_sets SET name=?,replies=?,size=?,revision=revision+1 WHERE id=? AND revision=?')
          .run(name, body, replies.length, id, previous.revision)
        if (!result.changes) throw new Conflict('REPLY_SET_CONFLICT')
      } else
        this.db
          .prepare('INSERT INTO quick_reply_sets(id,name,replies,size,revision) VALUES(?,?,?,?,1)')
          .run(id, name, body, replies.length)
      return { id, name, replies, revision: (previous?.revision ?? 0) + 1 }
    })
  }

  remove(id: string, revision: number) {
    if (!this.db.prepare('DELETE FROM quick_reply_sets WHERE id=? AND revision=?').run(id, revision).changes)
      throw new Conflict('REPLY_SET_CONFLICT')
  }
}
