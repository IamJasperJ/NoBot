import type { DatabaseSync } from 'node:sqlite'
import type { Message, UserMessage } from '@earendil-works/pi-ai'
import { imagePrefix, type MessagePart, maxImageBytes, messageImages } from '../../shared/images.ts'
import type { TextFile } from '../../shared/text-files.ts'
import { DomainError } from '../i18n/index.ts'

// Fetch only attachment IDs on the selected path. Keep image bytes out of history, searches and prompt previews.
export const imageColumn = `CASE WHEN m.role='user' THEN (
  SELECT json_group_array(image_id ORDER BY position) FROM message_images WHERE message_id=m.id
) END AS image_ids`

export function attachments(raw: unknown): { images?: string[] } {
  if (typeof raw !== 'string' || raw === '[]') return {}
  return { images: (JSON.parse(raw) as string[]).map((id) => imagePrefix + id) }
}

export type PlayerMessage = UserMessage & { files?: TextFile[]; images?: string[]; ordered?: MessagePart[] }

export function imageRefs(message: Message) {
  return message.role === 'user' ? (message as PlayerMessage).images : undefined
}

export class MessageImages {
  private readonly metadata
  private readonly insert
  constructor(db: DatabaseSync) {
    this.metadata = db.prepare('SELECT type,length(data) AS size FROM images WHERE id=?')
    this.insert = db.prepare('INSERT INTO message_images(message_id,position,image_id) VALUES(?,?,?)')
  }
  validate(images: string[]) {
    const ids = messageImages.parse(images).map((url) => url.slice(imagePrefix.length))
    for (const id of ids) {
      const row = this.metadata.get(id)
      if (!row) throw new DomainError('CHAT_IMAGE_NOT_FOUND')
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(String(row.type)) || Number(row.size) > maxImageBytes)
        throw new DomainError('CHAT_IMAGE_INVALID')
    }
    return ids
  }
  save(message: number, images: string[]) {
    for (const [position, id] of this.validate(images).entries()) this.insert.run(message, position, id)
  }
}
