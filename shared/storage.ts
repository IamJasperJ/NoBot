export type StorageSize = { count: number; bytes: number }
export type StorageCleanup = { images: StorageSize; clips: StorageSize }
export type StoragePreview = StorageCleanup & {
  ticket: string
  graceDays: number
  messages: StorageSize
  files: StorageSize
  versions: StorageSize
  chats: (StorageSize & { id: number; title: string })[]
  snapshots: { id: number; title: string; bytes: number }[]
  reclaimable: StorageCleanup
  protectedRecent: StorageSize
  protectedUnknown: StorageSize
}
