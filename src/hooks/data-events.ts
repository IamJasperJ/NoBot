// Data notifications carry identifiers, never persona text, lore contents, map details or settings values.
type WorldTarget = { worldId: number }
type ChatTarget = WorldTarget & { chatId: number }
type LoreTarget = WorldTarget & { chatId: number | null }

export interface DataEvents {
  'cast.changed': WorldTarget & { characterId: string; change: 'added' | 'updated' | 'reset' | 'removed' }
  'persona.changed': WorldTarget & { characterId: string; personaId: string | null }
  'atlas.changed':
    | (WorldTarget & { chatId: null; change: 'image' })
    | (ChatTarget & { change: 'location' })
    | (ChatTarget & { change: 'created' | 'updated' | 'deleted' | 'discovered'; landmarkId: number })
  'lorebook.changed': LoreTarget & { bookId: string }
  'lore.changed': LoreTarget &
    ({ change: 'created'; count: number; entryId: string | null } | { change: 'updated' | 'deleted'; entryId: string })
  'preset.changed': { worldId: null; presetId: string; change: 'created' | 'updated' | 'deleted' }
  'preset.bound': WorldTarget & { chatId: number | null; presetId: string | null }
  'preferences.changed': { worldId: null; change: 'updated' }
  'message.starred': ChatTarget & { messageId: number; starred: boolean }
}
