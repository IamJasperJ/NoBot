import { type BrowserContext, type Operation, projectsDialogue } from '../../shared/generation.ts'
import type { Chat } from './api.ts'
import { waitForPanels } from './plugins/automatic.ts'
import { collectInjections, projection } from './plugins/filters.ts'

export const compact = matchMedia('(max-width:759px)')

// History and the panels share the same /resume snapshot. Do not carry the window across revisions or tabs.
const firstRows = new WeakMap<Chat, number>()
export function trackHistory(chat: Chat, first?: number) {
  if (first !== undefined) firstRows.set(chat, first)
  return () => {
    firstRows.delete(chat)
  }
}
export function browserContext(chat: Chat): Omit<BrowserContext, 'projection' | 'injections'> {
  return { isMobile: compact.matches, firstDisplayed: firstRows.get(chat) }
}

export async function prepareGeneration(
  chat: Chat,
  operation: Operation,
  signal: AbortSignal,
  preview: boolean,
  ready?: () => void,
) {
  const browser: BrowserContext = browserContext(chat)
  if (!projectsDialogue(operation)) return { browser }
  if (chat.scriptPreset) await waitForPanels(chat.cursor.id, signal)
  ready?.()
  const pending = await collectInjections(chat, preview, signal)
  browser.injections = pending?.injections
  browser.projection = await projection(chat, operation, preview, signal)
  return { browser, accepted: pending?.accepted }
}

export async function generationContext(chat: Chat, operation: Operation, signal: AbortSignal) {
  return (await prepareGeneration(chat, operation, signal, true)).browser
}
