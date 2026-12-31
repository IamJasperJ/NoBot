import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { DomainError } from '../i18n/index.ts'
import { transaction } from './database.ts'

// Unknown legacy assets, device wallpapers and plugin-owned images do not expire.
// A draft has its own hold even if another device uploads identical bytes.
export const mediaSchema = `
  CREATE TABLE IF NOT EXISTS media_lifetime (
    kind TEXT NOT NULL CHECK(kind IN ('images','playback_clips')),
    id TEXT NOT NULL, touched INTEGER, PRIMARY KEY(kind,id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS draft_images (
    ticket TEXT PRIMARY KEY, image_id TEXT NOT NULL REFERENCES images(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS draft_images_by_image ON draft_images(image_id);
  -- Old holds have no trustworthy chat association. Never infer ownership from shared bytes.
  CREATE TABLE IF NOT EXISTS draft_image_owners (
    ticket TEXT PRIMARY KEY REFERENCES draft_images(ticket) ON DELETE CASCADE,
    chat_id INTEGER NOT NULL REFERENCES chats(id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS draft_image_owners_by_chat ON draft_image_owners(chat_id);
  CREATE TRIGGER IF NOT EXISTS release_chat_drafts BEFORE DELETE ON chats BEGIN
    DELETE FROM draft_images WHERE ticket IN (SELECT ticket FROM draft_image_owners WHERE chat_id=OLD.id);
  END;
  CREATE TRIGGER IF NOT EXISTS restart_image_grace AFTER DELETE ON draft_images BEGIN
    UPDATE media_lifetime SET touched=CAST(unixepoch('subsec')*1000 AS INTEGER)
      WHERE kind='images' AND id=OLD.image_id AND touched IS NOT NULL;
  END;
`

export function saveMedia(
  db: DatabaseSync,
  kind: 'images' | 'playback_clips',
  id: string,
  type: string,
  bytes: Buffer,
  reserved = false,
) {
  transaction(db, () => {
    const added = db.prepare(`INSERT OR IGNORE INTO ${kind} VALUES(?,?,?)`).run(id, type, bytes).changes
    if (added) db.prepare('INSERT INTO media_lifetime VALUES(?,?,?)').run(kind, id, reserved ? null : Date.now())
    else
      db.prepare('UPDATE media_lifetime SET touched=? WHERE kind=? AND id=? AND touched IS NOT NULL').run(
        reserved ? null : Date.now(),
        kind,
        id,
      )
  })
}

export class MediaHolds {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }

  draft(id: string, chatId: number) {
    const ticket = randomUUID()
    return transaction(this.db, () => {
      // Check the account-local ID only after the upload. The account's selected world may belong to another tab.
      if (!this.db.prepare('SELECT 1 FROM chats WHERE id=?').get(chatId)) throw new DomainError('CHAT_NOT_FOUND')
      this.db.prepare('INSERT INTO draft_images VALUES(?,?)').run(ticket, id)
      this.db.prepare('INSERT INTO draft_image_owners VALUES(?,?)').run(ticket, chatId)
      return ticket
    })
  }

  release(ticket: string) {
    this.db.prepare('DELETE FROM draft_images WHERE ticket=?').run(ticket)
  }

  wallpaper(id: string) {
    if (!this.db.prepare('SELECT 1 FROM images WHERE id=?').get(id)) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    this.db.prepare("UPDATE media_lifetime SET touched=NULL WHERE kind='images' AND id=?").run(id)
  }
}
