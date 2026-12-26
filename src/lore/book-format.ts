import { z } from 'zod'
import { bookData } from '../../shared/lorebook.ts'
import { patternFor } from './match.ts'
import { type LoreEntry, readBook, restricted } from './store.ts'

const record = z.record(z.string(), z.unknown())
const metadata = z.object({
  name: z.string().default(''),
  description: z.string().default(''),
  extensions: record.default({}),
  scan_depth: z.number().int().nonnegative().optional(),
  token_budget: z.number().int().nonnegative().optional(),
  recursive_scanning: z.boolean().optional(),
})
export type BookMeta = z.infer<typeof metadata>
const book = metadata.extend({
  spec: z.never().optional(),
  entries: z.union([z.array(z.unknown()), record]),
})
type Original = Record<string, unknown>

function validPattern(key: string) {
  if (key.startsWith('/')) return !!patternFor(key)
  try {
    return Boolean(new RegExp(key))
  } catch {
    return false
  }
}

export function decodeBook(raw: unknown) {
  const source = bookData(raw)
  const { entries: items, spec: _spec, ...meta } = book.parse(source)
  const entries: { entry: LoreEntry; original: Original }[] = []
  if (restricted(source) || restricted(meta.extensions)) return { ...meta, entries, skipped: Object.keys(items).length }
  let skipped = 0
  for (const item of Object.values(items)) {
    // Keep each entry paired with its own extensions even when earlier entries are filtered out.
    const [entry] = readBook({ ...meta, entries: [item] })
    if (!entry || (entry.useRegex && !entry.keys.every(validPattern))) {
      skipped++
      continue
    }
    entries.push({ entry, original: record.parse(item) })
  }
  return { ...meta, entries, skipped }
}

// V3 has one regex flag per entry. Escape literal keys when an entry also contains regex keys.
function keywords(e: LoreEntry) {
  if (e.useRegex !== undefined) return { keys: e.keys, use_regex: e.useRegex }
  const regex = e.keys.map(patternFor)
  if (e.secondary.some(patternFor)) return
  if (!regex.some(Boolean)) return { keys: e.keys, use_regex: false }
  if (e.secondary.length || e.keys.some((key, i) => !regex[i] && (key.includes('{{') || key.includes('<')))) return
  const keys = e.keys.map((key, i) => {
    if (regex[i]) return key
    const literal = RegExp.escape(key)
    return e.matchWholeWords === false || /\s/.test(key) ? literal : `(?<!\\w)${literal}(?!\\w)`
  })
  return { keys, use_regex: true }
}

const extraFields = [
  'position',
  'role',
  'depth',
  'scanDepth',
  'excludeRecursion',
  'preventRecursion',
  'delayUntilRecursion',
  'sticky',
  'cooldown',
  'delay',
  'probability',
  'matchWholeWords',
  'group',
  'groupOverride',
  'groupWeight',
  'useGroupScoring',
  'ignoreBudget',
  'triggers',
  'outletName',
  'vectorized',
  'matchPersonaDescription',
  'matchCharacterDescription',
  'matchCharacterPersonality',
  'matchCharacterDepthPrompt',
  'matchScenario',
  'matchCreatorNotes',
] as const

function encodeEntry(meta: BookMeta, entry: LoreEntry, original: Original = {}) {
  if (entry.personaId || entry.characterIds.length || restricted(original)) return
  const match = keywords(entry)
  if (!match || match.keys.some((k) => k.length > 2048) || (match.use_regex && !match.keys.every(validPattern))) return
  const extensions = record.parse(original.extensions ?? {})
  const id = original.id ?? original.uid
  const data = {
    ...match,
    ...(typeof id === 'string' || typeof id === 'number' ? { id } : {}),
    ...(entry.title && typeof original.comment === 'string' ? { comment: original.comment } : {}),
    name: entry.title,
    content: entry.content,
    enabled: entry.enabled,
    constant: entry.constant,
    insertion_order: entry.insertionOrder ?? entry.priority,
    priority: entry.priority,
    case_sensitive: entry.caseSensitive ?? undefined,
    selective: entry.secondary.length > 0,
    secondary_keys: entry.secondary,
    position: entry.position === 'before' ? 'before_char' : entry.position === 'after' ? 'after_char' : undefined,
    extensions,
  }
  // Decode the original first. Update only changed fields to preserve vendor extensions and spelling.
  const [base] = readBook({ ...meta, entries: [data] })
  if (!base) return
  if (base.logic !== entry.logic) extensions.selectiveLogic = ['any', 'notAll', 'none', 'all'].indexOf(entry.logic)
  if (base.probability !== entry.probability) delete extensions.useProbability
  if (base.caseSensitive !== entry.caseSensitive) {
    delete extensions.case_sensitive
    delete extensions.caseSensitive
  }
  for (const key of extraFields) {
    const value = entry[key]
    if (value === base[key] || (key === 'triggers' && JSON.stringify(value) === JSON.stringify(base.triggers))) continue
    if (meta.recursive_scanning === false && (key === 'excludeRecursion' || key === 'preventRecursion')) continue
    delete extensions[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)]
    if (value == null || (key === 'position' && data.position)) delete extensions[key]
    else extensions[key] = value
  }
  return data
}

export function encodeBook(meta: BookMeta, entries: { entry: LoreEntry; original?: Original }[]) {
  const fields = metadata.parse(meta)
  const items =
    restricted(meta) || restricted(fields.extensions)
      ? []
      : entries.map(({ entry, original }) => encodeEntry(fields, entry, original)).filter((e) => e !== undefined)
  return { spec: 'lorebook_v3' as const, data: { ...fields, entries: items } }
}
