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

  draft(id: string) {
    const ticket = randomUUID()
    this.db.prepare('INSERT INTO draft_images VALUES(?,?)').run(ticket, id)
    return ticket
  }

  release(ticket: string) {
    transaction(this.db, () => {
      const row = this.db.prepare('DELETE FROM draft_images WHERE ticket=? RETURNING image_id').get(ticket)
      if (row)
        this.db
          .prepare("UPDATE media_lifetime SET touched=? WHERE kind='images' AND id=? AND touched IS NOT NULL")
          .run(Date.now(), row.image_id!)
    })
  }

  wallpaper(id: string) {
    if (!this.db.prepare('SELECT 1 FROM images WHERE id=?').get(id)) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    this.db.prepare("UPDATE media_lifetime SET touched=NULL WHERE kind='images' AND id=?").run(id)
  }
}
