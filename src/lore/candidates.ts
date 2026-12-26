import { createHash } from 'node:crypto'
import type { ChatParticipant } from '../chats/participant.ts'
import type { Candidate } from './activation.ts'
import { readBook, type StoredEntry } from './store.ts'

// Privacy is resolved before any keyword, vector, recursion or plugin can see an entry.
// Timed effects belong to the speaker, even when multiple speakers use the same book.
export function speakerLore(entries: readonly StoredEntry[], speaker: ChatParticipant | undefined, persona?: string) {
  const actor = speaker?.characterId
  const candidates: Candidate[] = []
  for (const entry of entries) {
    if (entry.personaId && entry.personaId !== persona) continue
    if (entry.characterIds.length && (!actor || !entry.characterIds.includes(actor))) continue
    if (entry.bookActors && (!actor || !entry.bookActors.includes(actor))) continue
    candidates.push({
      source: entry.chatId !== null ? 'chat' : entry.personaId ? 'persona' : entry.bookActors ? 'character' : 'world',
      ...(entry.bookActors && { linked: true }),
      key: `lore/${actor ?? 'none'}/${entry.id}/${entry.updatedAt}`,
      entry,
    })
  }
  const book = speaker?.data.characterBook
  if (book)
    for (const [index, entry] of readBook(book).entries()) {
      const version =
        entry.sticky || entry.cooldown
          ? createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 16)
          : ''
      candidates.push({ key: `card/${actor}/${index}/${version}`, entry, source: 'character' })
    }
  return candidates
}
