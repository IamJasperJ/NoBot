import type { BrowserContext, Operation } from '../../shared/generation.ts'
import type { Chat } from './api.ts'
import { projection } from './plugins/filters.ts'

export const compact = matchMedia('(max-width:759px)')

// History and the panels share the same /resume snapshot. Do not carry the window across revisions or tabs.
const firstRows = new WeakMap<Chat, number>()
export function trackHistory(chat: Chat, first?: number) {
  if (first !== undefined) firstRows.set(chat, first)
  return () => {
    firstRows.delete(chat)
  }
}
export function browserContext(chat: Chat): Omit<BrowserContext, 'projection'> {
  return { isMobile: compact.matches, firstDisplayed: firstRows.get(chat) }
}

export async function generationContext(chat: Chat, operation: Operation, preview = true): Promise<BrowserContext> {
  return { ...browserContext(chat), projection: await projection(chat, operation, preview) }
}
