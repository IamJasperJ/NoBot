import { z } from 'zod'

export const maxEntryLength = 65536
export const maxEffectDuration = 1000000

const kind = z.enum(['character', 'tag', 'persona'])
const mode = z.enum(['oneOf', 'required', 'excluded'])
const label = z.string().trim().min(1).max(256)
export const filterItem = z.strictObject({ type: kind, state: mode, name: label })
export type FilterItem = z.infer<typeof filterItem>
export const mappings = z.array(z.strictObject({ type: kind, source: label, target: label })).max(1000)
export type Mappings = z.infer<typeof mappings>
export type ImportIssue = {
  index: number
  title: string
  reason: 'unsupported' | 'unmapped' | 'invalid' | 'regex' | 'empty'
}
export const bookFormat = z.enum(['v3', 'world-info'])
export type BookFormat = z.infer<typeof bookFormat>
export type ExportIssue = Pick<ImportIssue, 'index' | 'title'> & { reason: 'visibility' | 'regex' | 'invalid' }
export type ExportNotice = 'uid' | 'order' | 'budget' | 'filters' | 'actor' | 'persona' | 'regexCase'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function csv(value: unknown) {
  return typeof value === 'string'
    ? value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    : value
}

function converted(row: unknown, kind: 'risu' | 'memory' | 'novel') {
  if (!object(row)) return row
  if (kind === 'risu')
    return {
      ...row,
      key: csv(row.key),
      keysecondary: csv(row.secondkey),
      order: row.insertorder,
      constant: row.alwaysActive,
      probability: row.activationPercent ?? 100,
      position: 0,
    }
  if (kind === 'memory')
    return { ...row, key: row.keywords, content: row.entry, order: row.weight, position: 0, enabled: !!row.enabled }
  return {
    ...row,
    name: row.displayName,
    content: row.text,
    order: object(row.contextConfig) ? (row.contextConfig.budgetPriority ?? 0) : 0,
    position: 0,
    enabled: !!row.enabled,
  }
}

// Keep metadata, especially restrictions, when adapting third-party entry fields.
export function bookData(value: unknown): (Record<string, unknown> & { entries: object }) | undefined {
  if (!object(value)) return
  const book = value.spec === 'lorebook_v3' ? value.data : value
  if (!object(book)) return
  const kind =
    book.type === 'risu'
      ? 'risu'
      : book.kind === 'memory'
        ? 'memory'
        : book.lorebookVersion !== undefined
          ? 'novel'
          : undefined
  const entries = kind === 'risu' ? book.data : book.entries
  if (!entries || typeof entries !== 'object') return
  if (!kind) return { ...book, entries }
  const { type: _type, kind: _kind, lorebookVersion: _version, data: _data, ...meta } = book
  return { ...meta, entries: Object.values(entries).map((row) => converted(row, kind)) }
}

const oldFilter = z.strictObject({
  names: z.array(label).optional(),
  tags: z.array(label).optional(),
  isExclude: z.boolean().optional(),
})
const listed = z
  .array(z.strictObject({ type: kind, name: label, state: mode.optional(), exclude: z.boolean().optional() }))
  .max(100)
function parseFilter(raw: unknown): FilterItem[] | undefined {
  if (raw == null) return []
  if (Array.isArray(raw)) {
    const valid = listed.safeParse(raw)
    return valid.success &&
      !valid.data.some(
        (item) => item.state && item.exclude !== undefined && item.exclude !== (item.state === 'excluded'),
      )
      ? valid.data.map(({ type, name, state, exclude }) => ({
          type,
          name,
          state: state ?? (exclude ? 'excluded' : 'oneOf'),
        }))
      : undefined
  }
  const parsed = oldFilter.safeParse(raw)
  if (!parsed.success) return
  const { names = [], tags = [], isExclude } = parsed.data
  const result: FilterItem[] = names.map((name) => ({
    type: 'character',
    name,
    state: isExclude ? 'excluded' : 'oneOf',
  }))
  for (const name of tags)
    result.push({ type: 'tag', name, state: isExclude ? 'excluded' : names.length ? 'required' : 'oneOf' })
  return result.length <= 100 ? result : undefined
}

// Undefined means unsupported or conflicting rules, never unrestricted visibility.
export function externalFilter(item: unknown): FilterItem[] | undefined {
  if (!object(item)) return
  let result: FilterItem[] = []
  for (const data of [item, object(item.extensions) ? item.extensions : {}]) {
    for (const key of ['characterIds', 'character_ids', 'personaId', 'persona_id', 'visibility']) {
      const raw = data[key]
      if (Array.isArray(raw) ? raw.length : raw) return
    }
    const sources = [data.characterFilter, data.character_filter]
    if (data.characterFilterNames || data.characterFilterTags)
      sources.push({
        names: data.characterFilterNames,
        tags: data.characterFilterTags,
        isExclude: data.characterFilterExclude,
      })
    for (const source of sources) {
      const parsed = parseFilter(source)
      if (!parsed) return
      if (!parsed.length) continue
      if (result.length && JSON.stringify(result) !== JSON.stringify(parsed)) return
      result = parsed
    }
  }
  return result
}
export function filterKey(type: FilterItem['type'], name: string) {
  return `${type}/${name}`
}
export function filterSources(raw: unknown) {
  const sources = new Map<string, FilterItem>()
  const book = bookData(raw)
  if (book)
    for (const item of Object.values(book.entries)) {
      for (const rule of externalFilter(item) ?? []) sources.set(filterKey(rule.type, rule.name), rule)
    }
  return [...sources.values()]
}
