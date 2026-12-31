import { DatabaseSync } from 'node:sqlite'
import { parentPort } from 'node:worker_threads'
import sharp from 'sharp'
import { DomainError } from '../i18n/index.ts'
import type { AvatarInput, AvatarResult } from './avatars.ts'
import { ImageStore } from './cards.ts'

sharp.cache(false)
sharp.concurrency(1)

// Keep large SQLite blobs and decoder allocations off the HTTP thread.
function original(input: AvatarInput) {
  if ('bytes' in input) return input.bytes
  const db = new DatabaseSync(input.file, { readOnly: true })
  try {
    return new ImageStore(db).get(input.id).body
  } finally {
    db.close()
  }
}

parentPort!.on('message', async (input: AvatarInput) => {
  try {
    const thumbnail = await sharp(original(input), { limitInputPixels: 32 * 1024 * 1024, pages: 1 })
      .autoOrient()
      .resize(160, 160, { fit: 'cover', withoutEnlargement: true })
      .webp({ quality: 82, effort: 3 })
      .toBuffer()
    const bytes = new Uint8Array(thumbnail)
    parentPort!.postMessage(bytes, [bytes.buffer])
  } catch (error) {
    const code =
      error instanceof DomainError && error.code === 'AVATAR_NOT_FOUND' ? error.code : 'AVATAR_PREVIEW_FAILED'
    parentPort!.postMessage(code satisfies AvatarResult)
  }
})
