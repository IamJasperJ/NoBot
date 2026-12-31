import type { ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { WorkerQueue } from '../runtime/worker-queue.ts'

export type AvatarInput = { file: string; id: string } | { bytes: Uint8Array }
export type AvatarResult = Uint8Array<ArrayBuffer> | 'AVATAR_NOT_FOUND' | 'AVATAR_PREVIEW_FAILED'

const queue = new WorkerQueue<AvatarInput, AvatarResult>({
  url: new URL('./avatar-worker.ts', import.meta.url),
  failed: 'AVATAR_PREVIEW_FAILED',
  busy: 'AVATAR_PREVIEW_BUSY',
  timeout: 15000,
})

// One bounded cache per account. An avatar change produces a different content hash.
// A card and its chat can share the same in-flight conversion, even if one view closes.
export function avatarThumbnails(store: ChatStore) {
  const cache = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()
  let revision = store.storage.imageRevision
  async function convert(id: string) {
    const file = store.databaseFile
    const input = file ? { file, id } : { bytes: store.images.get(id).body }
    const result = await queue.submit(input, AbortSignal.timeout(60_000))
    if (typeof result === 'string') throw new DomainError(result)
    return result
  }

  return (id: string) => {
    if (revision !== store.storage.imageRevision) {
      cache.clear()
      revision = store.storage.imageRevision
    }
    const existing = cache.get(id)
    if (existing) cache.delete(id)
    const image =
      existing ??
      convert(id).catch((error) => {
        if (cache.get(id) === image) cache.delete(id)
        throw error
      })
    cache.set(id, image)
    if (cache.size > 96) cache.delete(cache.keys().next().value!)
    return image
  }
}
