import type { ChatParticipant } from '../chats/participant.ts'
import type { Candidate } from './activation.ts'
import type { LoreEntry, StoredEntry } from './store.ts'

// Privacy is resolved before any keyword, vector, recursion or plugin can see an entry.
// Timed effects belong to the speaker, even when multiple speakers use the same book.
export function speakerLore(entries: readonly StoredEntry[], speaker: ChatParticipant | undefined, persona?: string) {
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
    if (entry.bookPersona && entry.bookPersona !== persona) continue
    if (entry.personaId && entry.personaId !== persona) continue
    if (entry.characterIds.length && (!actor || !entry.characterIds.includes(actor))) continue
    if (entry.bookActors && (!actor || !entry.bookActors.includes(actor))) continue
    candidates.push({
      source:
        entry.chatId !== null
          ? 'chat'
          : entry.bookPersona || entry.personaId
            ? 'persona'
            : entry.bookActors
              ? 'character'
              : 'world',
      ...(entry.bookBudget && { bookBudget: entry.bookBudget }),
      publicReference: entry.publicReference,
      key: `lore/${actor ?? 'none'}/${entry.id}/${entry.updatedAt}`,
      entry,
    })
  }
  return candidates
}
