import { z } from 'zod'
import {
  bookData,
  type ExportIssue,
  type ExportNotice,
  externalFilter,
  filterKey,
  type ImportIssue,
  type Mappings,
} from '../../shared/lorebook.ts'
import { patternFor } from './match.ts'
import { type LoreEntry, logics, mappingIndex, readBook, restricted } from './store.ts'

const record = z.record(z.string(), z.unknown())
const metadata = z.object({
  name: z.string().default(''),
  description: z.string().default(''),
  extensions: record.default({}),
  scan_depth: z.number().int().nonnegative().optional(),
  token_budget: z.number().int().nonnegative().optional(),
  recursive_scanning: z.boolean().optional(),
})
export type BookMeta = z.infer<typeof metadata> & { bindings?: Mappings }
const book = metadata.extend({
  spec: z.never().optional(),
  entries: z.union([z.array(z.unknown()), record]),
})
type Original = Record<string, unknown>
export type BookSource = { entry: LoreEntry; original?: Original; uid?: number }
export type BookReport = { issues: ExportIssue[]; notices: Set<ExportNotice> }

function validPattern(key: string) {
  if (key.startsWith('/')) return !!patternFor(key)
  try {
    return Boolean(new RegExp(key))
  } catch {
    return false
  }
}

// Tavern exports an entry-wide V3 regex flag even when its scanner uses per-key /patterns/.
// Recognize its World Info metadata at the import boundary and keep the original for export.
function importEntry(data: Original) {
  const ext = data.extensions
  if (
    data.use_regex === true &&
    ext &&
    typeof ext === 'object' &&
    'display_index' in ext &&
    typeof ext.display_index === 'number' &&
    'selectiveLogic' in ext &&
    typeof ext.selectiveLogic === 'number'
  ) {
    const { use_regex: _flag, ...entry } = data
    return entry
  }
  return data
}

export function decodeBook(raw: unknown, bindings: Mappings | 'defer' = []) {
  const standalone = raw && typeof raw === 'object' && 'spec' in raw && raw.spec === 'lorebook_v3'
  const source = bookData(raw)
  const { entries: items, spec: _spec, ...meta } = book.parse(source)
  const entries: { entry: LoreEntry; original: Original }[] = []
  const issues: ImportIssue[] = []
  const resolved = bindings === 'defer' ? undefined : mappingIndex(bindings)
  const blocked = restricted(source)
  for (const [index, [key, item]] of Object.entries(items).entries()) {
    const filter = externalFilter(item)
    const data = record.safeParse(item).data
    const label = data?.name || data?.comment
    const title = typeof label === 'string' ? label.slice(0, 120) : ''
    let reason: ImportIssue['reason']
    if (blocked || !filter) reason = 'unsupported'
    else if (resolved && filter.some((f) => !resolved.has(filterKey(f.type, f.name)))) reason = 'unmapped'
    else if (typeof data?.content !== 'string' || !data.content.trim()) reason = 'empty'
    else {
      const normalized = standalone ? data : importEntry(data)
      const [entry] = readBook({ ...meta, entries: [normalized] }, resolved ? () => resolved : 'defer')
      if (!entry) reason = 'invalid'
      else if (entry.useRegex && !entry.keys.every(validPattern)) reason = 'regex'
      else {
        if (!Array.isArray(items) && data.uid === undefined && data.id === undefined && /^(0|[1-9]\d*)$/.test(key))
          data.uid = Number(key)
        entries.push({ entry, original: data })
        continue
      }
    }
    issues.push({ index, title, reason })
  }
  // 外部名称与本地身份的对应关系只保留在书库元数据里，不能随原书公开。
  return {
    ...meta,
    ...(bindings !== 'defer' && bindings.length && { bindings }),
    entries,
    skipped: issues.length,
    ...(issues.length && { issues }),
  }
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
  const match = keywords(entry)
  if (!match || match.keys.some((k) => k.length > 2048) || (match.use_regex && !match.keys.every(validPattern)))
    return 'regex'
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
  if (!base) return 'invalid'
  if (base.logic !== entry.logic) extensions.selectiveLogic = logics.indexOf(entry.logic)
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

export function encodeBook(meta: BookMeta, entries: Iterable<BookSource>, report?: BookReport) {
  const fields = metadata.parse(meta)
  const blocked = restricted(meta) || restricted(fields.extensions)
  const items = []
  let index = 0
  for (const { entry, original } of entries) {
    const result =
      blocked || entry.personaId || entry.characterIds.length || entry.visibility?.length || restricted(original)
        ? 'visibility'
        : encodeEntry(fields, entry, original)
    if (typeof result === 'string') report?.issues.push({ index, title: entry.title, reason: result })
    else items.push(result)
    index++
  }
  return { spec: 'lorebook_v3' as const, data: { ...fields, entries: items } }
}
