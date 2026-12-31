import { createHash } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { TavernKind } from '../../../shared/tavern-import.ts'

// Keep only content fingerprints and native IDs. No archive paths or account names are persisted.
export const importReceiptSchema = `
  CREATE TABLE IF NOT EXISTS import_receipts (
    kind TEXT NOT NULL, digest TEXT NOT NULL, target TEXT NOT NULL,
    PRIMARY KEY(kind,digest)
  ) STRICT, WITHOUT ROWID;
`

const character = 'SELECT 1 FROM characters WHERE id=? AND archived_at IS NULL'
const targets = {
  characters: character,
  personas: character,
  books: 'SELECT 1 FROM lorebooks WHERE id=?',
  presets: 'SELECT 1 FROM prompt_presets WHERE id=?',
  regex: "SELECT 1 FROM global_regex,json_each(scripts) AS r WHERE global_regex.id=1 AND r.value->>'id'=?",
  quickReplies: 'SELECT 1 FROM quick_reply_sets WHERE id=?',
  chats: 'SELECT 1 FROM chats WHERE id=?',
  groups: 'SELECT 1 FROM group_profiles WHERE id=?',
}

export type Resource = Exclude<TavernKind, 'attachments'>

export function fingerprint(source: Buffer | string) {
  return createHash('sha256').update(source).digest('hex')
}

export function receipts(db: DatabaseSync) {
  const lookup = db.prepare('SELECT target FROM import_receipts WHERE kind=? AND digest=?')
  const write = db.prepare('INSERT OR REPLACE INTO import_receipts(kind,digest,target) VALUES (?,?,?)')
  const statements = new Map<Resource, StatementSync>()
  return {
    find(kind: Resource, digest: string) {
      const row = lookup.get(kind, digest)
      if (!row) return
      let exists = statements.get(kind)
      if (!exists) {
        exists = db.prepare(targets[kind])
        statements.set(kind, exists)
      }
      if (exists.get(row.target!)) return String(row.target)
    },
    record(kind: Resource, digest: string, id: string) {
      write.run(kind, digest, id)
    },
  }
}
