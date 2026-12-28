import { hash, randomUUID } from 'node:crypto'
import type { ChatStore } from '../chats/store.ts'

type Row = ReturnType<ChatStore['timeline']['pluginHistory']>['messages'][number]
export type HistoryReceipt = { id: string; positions: Map<string, number> }

// Each grant retains only fingerprints of its most recent public window. A reference is
// safe only after the fresh projection agrees on id, text, speaker, role and branch index.
export function encodeHistory(rows: Row[], previous?: HistoryReceipt) {
  const next: HistoryReceipt = { id: randomUUID(), positions: new Map() }
  const messages = rows.map((row, index) => {
    const fingerprint = hash('sha256', JSON.stringify(row), 'base64')
    next.positions.set(fingerprint, index)
    return previous?.positions.get(fingerprint) ?? row
  })
  return { next, messages }
}
