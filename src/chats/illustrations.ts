import type { DatabaseSync } from 'node:sqlite'
import { imagePrefix } from '../../shared/images.ts'
import { DomainError } from '../i18n/index.ts'
import { transaction } from '../storage/database.ts'

export const illustrationSchema = `
CREATE TABLE IF NOT EXISTS message_illustrations (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  image_id TEXT NOT NULL REFERENCES images(id),
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  UNIQUE(message_id,image_id)
) STRICT;
`

type Illustrated = { id: number; illustrations?: { urls: string[]; index: number } }

// Illustrations are presentation data. Never send them as model attachments or include them in text search.
export function hydrateIllustrations(db: DatabaseSync, lines: Illustrated[]) {
  if (!lines.length) return
  const byId = new Map(lines.map((line) => [line.id, line]))
  const rows = db.prepare(`SELECT message_id,image_id,active FROM message_illustrations
   WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
  for (const row of rows.iterate(JSON.stringify([...byId.keys()]))) {
    const item = byId.get(Number(row.message_id))!
    item.illustrations ??= { urls: [], index: 0 }
    const gallery = item.illustrations
    if (row.active) gallery.index = gallery.urls.length
    gallery.urls.push(imagePrefix + String(row.image_id))
  }
}

export function setIllustrations(db: DatabaseSync, id: number, urls: string[], append: boolean) {
  return transaction(db, () => {
    const ids = urls.map((url) => url.slice(imagePrefix.length))
    if (append) {
      const insert = db.prepare(`INSERT OR IGNORE INTO message_illustrations(message_id,image_id,active)
      SELECT ?,id,0 FROM images WHERE id=?`)
      const exists = db.prepare('SELECT 1 FROM images WHERE id=?')
      for (const image of ids) {
        if (!exists.get(image)) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
        insert.run(id, image)
      }
    }
    const first = ids[0]!
    if (!db.prepare('SELECT 1 FROM message_illustrations WHERE message_id=? AND image_id=?').get(id, first))
      throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    db.prepare('UPDATE message_illustrations SET active=(image_id=?) WHERE message_id=?').run(first, id)
    return { ok: true }
  })
}

export function removeIllustration(db: DatabaseSync, id: number, url: string) {
  return transaction(db, () => {
    const imageId = url.slice(imagePrefix.length)
    const row = db
      .prepare('SELECT active FROM message_illustrations WHERE message_id=? AND image_id=?')
      .get(id, imageId)
    if (!row) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    db.prepare('DELETE FROM message_illustrations WHERE message_id=? AND image_id=?').run(id, imageId)
    if (row.active) {
      db.prepare(
        `UPDATE message_illustrations SET active=1
         WHERE rowid=(SELECT max(rowid) FROM message_illustrations WHERE message_id=?)`,
      ).run(id)
    }
    return { ok: true }
  })
}
