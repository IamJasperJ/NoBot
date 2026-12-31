export const maxBackupBytes = 2 * 1024 ** 3
export const uploadChunkBytes = 4 * 1024 ** 2
export type UploadStatus = { ticket: string; offset: number }
export type TavernProgress = { processed: number; kind?: TavernKind }
export type TavernEvent = { progress: TavernProgress } | { report: TavernReport } | { error: string; status: number }
export const tavernKinds = [
  'characters',
  'personas',
  'books',
  'presets',
  'regex',
  'quickReplies',
  'groups',
  'chats',
  'attachments',
] as const

export type TavernKind = (typeof tavernKinds)[number]
export interface TavernItem {
  kind: TavernKind
  path: string
  title: string
  status: 'ready' | 'duplicate' | 'conflict' | 'invalid' | 'imported' | 'skipped'
  warnings: string[]
  chatId?: number
}
export interface TavernReport {
  ticket: string
  items: TavernItem[]
  warnings: string[]
}
