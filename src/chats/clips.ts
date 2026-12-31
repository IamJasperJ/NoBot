import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type ClipKind, clipPrefix, maxClipBytes } from '../../shared/clips.ts'

import { saveMedia } from '../storage/media.ts'

// Playback assets are never eligible as model inputs, avatars or plugin image references.
export const clipSchema = `
  CREATE TABLE IF NOT EXISTS playback_clips (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS message_clips (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    clip_id TEXT NOT NULL REFERENCES playback_clips(id),
    position INTEGER NOT NULL CHECK(position>=0), active INTEGER NOT NULL CHECK(active IN (0,1)),
    PRIMARY KEY(message_id,clip_id)
  ) STRICT, WITHOUT ROWID;
`

function clipType(bytes: Buffer, kind: ClipKind) {
  if (bytes.length < 12 || bytes.length > maxClipBytes) return
  const signature = bytes.toString('latin1', 0, 4)
  if (bytes.toString('latin1', 4, 8) === 'ftyp') {
    const size = bytes.readUInt32BE(0)
    if (size < 16 || size > bytes.length) return
    const brand = bytes.toString('latin1', 8, 12)
    if (/^(?:isom|iso[1-9]|mp4[12]|M4[AV] |avc1)$/.test(brand)) return `${kind}/mp4`
    if (kind === 'video' && brand === 'qt  ') return 'video/quicktime'
  }
  if (bytes.readUInt32BE(0) === 0x1a45dfa3 && bytes.subarray(0, 128).includes('webm')) return `${kind}/webm`
  if (signature === 'OggS' && !bytes[4]) return `${kind}/ogg`
  if (kind !== 'audio') return
  if (signature === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') return 'audio/wav'
  if (signature === 'fLaC') return 'audio/flac'
  if (signature.startsWith('ID3') || (bytes.readUInt16BE(0) & 0xffe6) === 0xffe2) return 'audio/mpeg'
}

export class ClipStore {
  private readonly db: DatabaseSync
  private readonly stat
  private readonly slice

  constructor(db: DatabaseSync) {
    this.db = db
    this.stat = db.prepare('SELECT type,length(data) size FROM playback_clips WHERE id=?')
    this.slice = db.prepare('SELECT substr(data,?,?) part FROM playback_clips WHERE id=?')
  }

  add(bytes: Buffer, kind: ClipKind) {
    const type = clipType(bytes, kind)
    if (!type) return
    const id = createHash('sha256').update(type).update(bytes).digest('hex')
    saveMedia(this.db, 'playback_clips', id, type, bytes)
    return `${clipPrefix}${kind}/${id}`
  }

  open(kind: string, id: string) {
    const row = this.stat.get(id)
    if (!row || typeof row.type !== 'string' || !row.type.startsWith(`${kind}/`)) return
    return {
      type: row.type,
      size: Number(row.size),
      read: (start: number, length: number) => this.slice.get(start + 1, length, id)?.part as Uint8Array,
    }
  }
}
