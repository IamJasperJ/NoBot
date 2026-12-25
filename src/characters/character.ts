import { z } from 'zod'
import { DomainError } from '../i18n/index.ts'

// Fill in required V2 fields and preserve extensions. Keep runtime activation state out of the card.
const extensionsSchema = z.record(z.string(), z.unknown()).default({})
export const characterBook = z.looseObject({
  extensions: extensionsSchema,
  entries: z.array(
    z.looseObject({
      keys: z.array(z.string()).default([]),
      content: z.string(),
      extensions: extensionsSchema,
      enabled: z.boolean().default(true),
      insertion_order: z.number().default(100),
    }),
  ),
  scan_depth: z.number().int().nonnegative().optional(),
  token_budget: z.number().int().nonnegative().optional(),
  recursive_scanning: z.boolean().optional(),
})

// A player or an AI can use the same card. Control, story progress, and model settings belong to the chat.
export interface CharacterData {
  name: string
  avatar: string | null
  description: string
  // Other participants see only the name and any description the author explicitly made public.
  publicDescription: string
  tags: string[]
  personality: string
  talkativeness: number
  scenario: string
  greeting: string
  alternateGreetings: string[]
  exampleDialogue: string
  systemPrompt: string
  postHistoryInstructions: string
  creator: string
  creatorNotes: string
  characterVersion: string
  characterBook: z.infer<typeof characterBook> | null
  extensions: Record<string, unknown>
}

export interface Character extends CharacterData {
  id: string
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export type CharacterPatch = Partial<Omit<CharacterData, 'characterBook'>> & {
  characterBook?: z.input<typeof characterBook> | null
}
export type NewCharacter = { name: string } & CharacterPatch

function text(value: unknown, field: string) {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new DomainError('TEXT_REQUIRED', { field })
  return value
}

function strings(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new DomainError('STRING_ARRAY_REQUIRED', { field })
  }
  return value
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Apply the same validation and defaults when creating, editing, or importing a card.
export function parseCharacter(value: unknown): CharacterData {
  return normalizeCharacter(value)
}

function normalizeCharacter(value: unknown, base?: CharacterData): CharacterData {
  if (!isObject(value)) throw new DomainError('INVALID_CHARACTER_DATA')
  const name = text(value.name, 'name').trim()
  if (!name) throw new DomainError('EMPTY_CHARACTER_NAME')
  if (/[\r\n]/.test(name)) throw new DomainError('MULTILINE_CHARACTER_NAME')
  const tags = strings(value.tags, 'tags')
    .map((tag) => tag.trim())
    .filter(Boolean)
  const extensions = value.extensions === undefined ? {} : value.extensions
  if (!isObject(extensions)) throw new DomainError('INVALID_EXTENSIONS')

  const talkativeness = value.talkativeness ?? 0.5
  if (typeof talkativeness !== 'number' || !Number.isFinite(talkativeness) || talkativeness < 0 || talkativeness > 1)
    throw new DomainError('INVALID_TALKATIVENESS')
  // World and chat overrides cannot change the lorebook, so reuse its validated entries.
  let book = base?.characterBook ?? null
  if (value.characterBook !== book) book = value.characterBook == null ? null : characterBook.parse(value.characterBook)
  const data = {
    name,
    talkativeness,
    avatar: text(value.avatar ?? '', 'avatar').trim() || null,
    description: text(value.description, 'description'),
    publicDescription: text(value.publicDescription, 'publicDescription'),
    tags: [...new Set(tags)],
    personality: text(value.personality, 'personality'),
    scenario: text(value.scenario, 'scenario'),
    greeting: text(value.greeting, 'greeting'),
    alternateGreetings: strings(value.alternateGreetings, 'alternateGreetings'),
    exampleDialogue: text(value.exampleDialogue, 'exampleDialogue'),
    systemPrompt: text(value.systemPrompt, 'systemPrompt'),
    postHistoryInstructions: text(value.postHistoryInstructions, 'postHistoryInstructions'),
    creator: text(value.creator, 'creator'),
    creatorNotes: text(value.creatorNotes, 'creatorNotes'),
    characterVersion: text(value.characterVersion, 'characterVersion'),
    characterBook: book,
    extensions,
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(data, key)) throw new DomainError('UNKNOWN_CHARACTER_FIELD', { key })
  }
  return data
}

export function patchCharacter(current: CharacterData, patch: unknown): CharacterData {
  if (!isObject(patch)) throw new DomainError('INVALID_CHARACTER_PATCH')
  const next = { ...current, ...patch }
  if (isObject(patch.extensions)) next.extensions = { ...current.extensions, ...patch.extensions }
  return normalizeCharacter(next, current)
}
