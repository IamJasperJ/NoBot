import type { DatabaseSync } from 'node:sqlite'
import { clipPrefix, clipRef } from '../../shared/clips.ts'
import { imagePrefix, isImageUrl } from '../../shared/images.ts'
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

export type ImportedGallery = { urls: string[]; index: number }
type Illustrated = { id: number; illustrations?: ImportedGallery }

// Image rows retain insertion order. A clip only needs its absolute slot in that sequence.
// Hydrate references for one page without fetching media bytes.
export function hydrateIllustrations(db: DatabaseSync, lines: Illustrated[]) {
  if (!lines.length) return
  const byId = new Map(lines.map((line) => [line.id, line]))
  const ids = JSON.stringify([...byId.keys()])
  const rows = db.prepare(`SELECT message_id,image_id,active FROM message_illustrations
   WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
  for (const row of rows.iterate(ids)) {
    const item = byId.get(Number(row.message_id))!
    item.illustrations ??= { urls: [], index: 0 }
    const gallery = item.illustrations
    if (row.active) gallery.index = gallery.urls.length
    gallery.urls.push(imagePrefix + String(row.image_id))
  }
  const clips = db.prepare(`SELECT m.message_id,m.clip_id,m.position,m.active,c.type FROM message_clips m
    CROSS JOIN playback_clips c ON c.id=m.clip_id
    WHERE m.message_id IN (SELECT value FROM json_each(?)) ORDER BY m.message_id,m.position`)
  for (const row of clips.iterate(ids)) {
    const item = byId.get(Number(row.message_id))!
    item.illustrations ??= { urls: [], index: 0 }
    const gallery = item.illustrations
    const position = Number(row.position)
    gallery.urls.splice(position, 0, `${clipPrefix}${String(row.type).split('/')[0]}/${row.clip_id}`)
    if (row.active) gallery.index = position
    else if (position <= gallery.index) gallery.index++
  }
}

// The caller owns a transaction. Only the importer can add playback assets.
export function galleryWriter(db: DatabaseSync) {
  const image = db.prepare(
    'INSERT INTO message_illustrations(message_id,image_id,active) SELECT ?,id,? FROM images WHERE id=?',
  )
  const clip = db.prepare(
    'INSERT INTO message_clips(message_id,clip_id,position,active) SELECT ?,id,?,? FROM playback_clips WHERE id=? AND type LIKE ?',
  )
  return (id: number, { urls, index }: ImportedGallery) => {
    if (!urls[index] || new Set(urls).size !== urls.length) throw new DomainError('INVALID_CHAT_FORMAT')
    for (const [position, url] of urls.entries()) {
      const ref = clipRef(url)
      const active = Number(position === index)
      const result = ref
        ? clip.run(id, position, active, ref.id, `${ref.kind}/%`)
        : isImageUrl(url)
          ? image.run(id, active, url.slice(imagePrefix.length))
          : undefined
      if (!result?.changes) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    }
  }
}

function galleryFor(db: DatabaseSync, id: number) {
  const line: Illustrated = { id }
  hydrateIllustrations(db, [line])
  return line.illustrations ?? { urls: [], index: 0 }
}

function select(db: DatabaseSync, id: number, url: string) {
  const ref = clipRef(url)
  db.prepare('UPDATE message_illustrations SET active=(image_id=?) WHERE message_id=?').run(
    ref ? '' : url.slice(imagePrefix.length),
    id,
  )
  db.prepare('UPDATE message_clips SET active=(clip_id=?) WHERE message_id=?').run(ref?.id ?? '', id)
}

export function setIllustrations(db: DatabaseSync, id: number, urls: string[], append: boolean) {
  return transaction(db, () => {
    if (append) {
      const insert = db.prepare('INSERT OR IGNORE INTO message_illustrations(message_id,image_id,active) VALUES(?,?,0)')
      const exists = db.prepare('SELECT 1 FROM images WHERE id=?')
      for (const url of urls) {
        const image = url.slice(imagePrefix.length)
        if (!isImageUrl(url) || !exists.get(image)) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
        insert.run(id, image)
      }
    }
    const first = urls[0]!
    if (!galleryFor(db, id).urls.includes(first)) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    select(db, id, first)
    return { ok: true }
  })
}

export function removeIllustration(db: DatabaseSync, id: number, url: string) {
  return transaction(db, () => {
    const gallery = galleryFor(db, id)
    const position = gallery.urls.indexOf(url)
    if (position < 0) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
    const ref = clipRef(url)
    if (ref) db.prepare('DELETE FROM message_clips WHERE message_id=? AND clip_id=?').run(id, ref.id)
    else
      db.prepare('DELETE FROM message_illustrations WHERE message_id=? AND image_id=?').run(
        id,
        url.slice(imagePrefix.length),
      )
    db.prepare('UPDATE message_clips SET position=position-1 WHERE message_id=? AND position>?').run(id, position)
    if (position === gallery.index) {
      gallery.urls.splice(position, 1)
      if (gallery.urls.length) select(db, id, gallery.urls.at(-1)!)
    }
    return { ok: true }
  })
}
