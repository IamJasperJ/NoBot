import { createHash } from 'node:crypto'
import type { ChatParticipant } from '../chats/participant.ts'
import type { Candidate } from './activation.ts'
import { type LoreEntry, mappingIndex, readBook, type StoredEntry } from './store.ts'

// Privacy is resolved before any keyword, vector, recursion or plugin can see an entry.
// Timed effects belong to the speaker, even when multiple speakers use the same book.
export function speakerLore(
  entries: readonly StoredEntry[],
  speaker: ChatParticipant | undefined,
  persona?: string,
  bindings?: () => Parameters<typeof mappingIndex>[0],
) {
  const actor = speaker?.characterId
  const candidates: Candidate[] = []
  function visible(entry: LoreEntry) {
    let any = false,
      matched = false
    for (const rule of entry.visibility ?? []) {
      const hit =
        rule.type === 'character'
          ? actor === rule.name
          : rule.type === 'persona'
            ? persona === rule.name
            : (speaker?.data.tags.includes(rule.name) ?? false)
      if ((rule.state === 'excluded' && hit) || (rule.state === 'required' && !hit)) return false
      if (rule.state === 'oneOf') {
        any = true
        matched ||= hit
      }
    }
    return !any || matched
  }
  for (const entry of entries) {
    if (!visible(entry)) continue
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
  let resolved: Map<string, string> | undefined
  if (book)
    for (const [index, entry] of readBook(book, () => (resolved ??= mappingIndex(bindings?.() ?? []))).entries()) {
      if (!visible(entry)) continue
      const version =
        entry.sticky || entry.cooldown
          ? createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 16)
          : ''
      candidates.push({ key: `card/${actor}/${index}/${version}`, entry, source: 'character' })
    }
  return candidates
}
