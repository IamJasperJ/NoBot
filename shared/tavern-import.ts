export const maxBackupBytes = 128 * 1024 * 1024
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
