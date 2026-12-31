import { type Character, type CharacterData, patchCharacter } from '../characters/character.ts'
import { DomainError } from '../i18n/index.ts'

// World overrides affect roleplay fields only. The original card retains authorship, version, and extensions.
const fields = [
  'name',
  'avatar',
  'description',
  'publicDescription',
  'personaInjection',
  'tags',
  'personality',
  'talkativeness',
  'scenario',
  'greeting',
  'alternateGreetings',
  'exampleDialogue',
  'systemPrompt',
  'postHistoryInstructions',
] as const

type Field = (typeof fields)[number]
export type WorldOverrides = Partial<Pick<CharacterData, Field>>

export interface WorldCharacter {
  worldId: number
  revision: number
  characterId: string
  overrides: WorldOverrides
  data: CharacterData
}

export function resolveWorldCharacter(worldId: number, card: Character, value: unknown, revision = 0): WorldCharacter {
  const { id, createdAt: _createdAt, updatedAt: _updatedAt, archivedAt: _archivedAt, ...base } = card
  return { worldId, revision, characterId: id, ...applyOverrides(base, value) }
}

// World and chat overrides allow the same fields. Each layer stores only its own changes.
export function applyOverrides(base: CharacterData, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('INVALID_CHARACTER_OVERRIDES')
  const keys = Object.keys(value)
  for (const key of keys) {
    if (!fields.some((field) => field === key)) throw new DomainError('FIELD_OVERRIDE_FORBIDDEN', { key })
  }

  const data = patchCharacter(base, value)
  // Store only explicit overrides so all other fields follow future card edits.
  const overrides = Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, data[key]]))
  return { overrides, data }
}
