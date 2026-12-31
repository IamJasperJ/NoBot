import { DomainError } from '../i18n/index.ts'
import { compute, type Steps } from '../prompt/work.ts'
import { WorkerQueue } from '../runtime/worker-queue.ts'
import { LiteralIndex } from './keyword-index.ts'
import { evaluatePattern, type PatternQuery } from './pattern.ts'
import type { LoreSettings } from './settings.ts'
import type { LoreEntry } from './store.ts'

export interface ScanFields {
  personaDescription?: string
  characterDescription?: string
  characterPersonality?: string
  characterDepthPrompt?: string
  scenario?: string
  creatorNotes?: string
  injected?: string
}

type BufferText = { raw: string; exact?: LiteralIndex; lower?: LiteralIndex; matches?: Map<RegExp, boolean> }
const queue = new WorkerQueue<PatternQuery, boolean | null>({
  url: new URL('./pattern-worker.ts', import.meta.url),
  timeout: 5000,
  busy: 'REGEX_BUSY',
  failed: 'REGEX_WORKER_FAILED',
})

export function patternFor(key: string) {
  const parts = /^\/(.+)\/([gimsuy]*)$/s.exec(key)
  if (!parts || /(^|[^\\])\//.test(parts[1]!)) return null
  try {
    return new RegExp(parts[1]!, parts[2])
  } catch {
    return null
  }
}

function* testPattern(pattern: RegExp, buffer: BufferText): Steps<boolean | null> {
  // Simple bounded patterns have no unbounded repetitions or backreferences.
  if (pattern.source.length <= 256 && !/[+*?{}()|\\]/.test(pattern.source)) {
    pattern.lastIndex = 0
    return pattern.test(buffer.raw)
  }
  buffer.matches ??= new Map()
  const cached = buffer.matches.get(pattern)
  if (cached !== undefined) return cached
  const query = { pattern, input: buffer.raw }
  const match = yield* compute(
    () => evaluatePattern(query),
    (signal) => queue.submit(query, signal),
  )
  if (match !== null) buffer.matches.set(pattern, match)
  return match
}

const separator = '\n\x01'
function fieldMask(entry: LoreEntry) {
  return (
    Number(entry.matchPersonaDescription) |
    (Number(entry.matchCharacterDescription) << 1) |
    (Number(entry.matchCharacterPersonality) << 2) |
    (Number(entry.matchCharacterDepthPrompt) << 3) |
    (Number(entry.matchScenario) << 4) |
    (Number(entry.matchCreatorNotes) << 5)
  )
}

// Scan only visible messages and fields, newest message first.
// Separate messages so a literal key cannot span adjacent lines of dialogue.
export class LoreMatcher {
  private patterns = new Map<string, RegExp | null>()
  private buffers = new Map<number, BufferText>()
  private fields: (string | undefined)[]
  private recent: string[]
  private settings: LoreSettings
  private expand: (key: string) => string
  private extra = ''
  private depth = 0

  constructor(recent: string[], fields: ScanFields, settings: LoreSettings, expand: (key: string) => string) {
    this.recent = recent
      .slice(-1000)
      .reverse()
      .map((line) => line.trim())
    this.settings = settings
    this.expand = expand
    this.fields = [
      fields.personaDescription,
      fields.characterDescription,
      fields.characterPersonality,
      fields.characterDepthPrompt,
      fields.scenario,
      fields.creatorNotes,
      fields.injected,
    ]
  }

  begin(depth: number, extra: string) {
    this.buffers.clear()
    this.depth = depth
    this.extra = extra
  }

  private buffer(entry: LoreEntry): BufferText {
    const depth = entry.scanDepth ?? this.depth
    const mask = fieldMask(entry)
    const id = depth * 64 + mask
    const cached = this.buffers.get(id)
    if (cached) return cached
    let raw = ''
    if (depth > 0) {
      raw = `\x01${this.recent.slice(0, depth).join(separator)}`
      for (const [i, field] of this.fields.entries())
        if (field && (i === 6 || mask & (1 << i))) raw += separator + field
      if (this.extra) raw += separator + this.extra
    }
    const value = { raw }
    if (this.buffers.size >= 64) this.buffers.clear()
    this.buffers.set(id, value)
    return value
  }

  private pattern(key: string, explicit: boolean, sensitive: boolean) {
    const cacheKey = explicit ? `${sensitive ? 'case' : 'fold'}/${key}` : key
    const known = this.patterns.get(cacheKey)
    if (known !== undefined) return known
    let value = patternFor(key)
    if (!value && explicit && !key.startsWith('/')) {
      try {
        value = new RegExp(key, sensitive ? '' : 'i')
      } catch {
        value = null
      }
    }
    this.patterns.set(cacheKey, value)
    return value
  }

  private expandKey(key: string) {
    return key.includes('{{') || key.includes('<') ? this.expand(key).trim() : key
  }

  // An OR needs one hit; an AND needs one miss to disprove it. Only group scoring needs
  // every hit. Fail the scan when an interrupted evaluation could still change the decision.
  private *count(entry: LoreEntry, keys: readonly string[], mode: 'any' | 'all' | 'score'): Steps<number> {
    const buffer = this.buffer(entry)
    const sensitive = entry.caseSensitive ?? this.settings.caseSensitive
    const whole = entry.matchWholeWords ?? this.settings.matchWholeWords
    // Validate the entire explicit V3 list before applying short-circuit evaluation.
    const explicit = entry.useRegex
      ? keys.map((key) => {
          const raw = this.expandKey(key)
          return raw ? this.pattern(raw, true, sensitive) : false
        })
      : undefined
    if (explicit?.includes(null)) return 0
    let hits = 0
    let unknown = false
    for (const [i, key] of keys.entries()) {
      let result: boolean | null = false
      if (explicit) {
        const pattern = explicit[i]
        if (pattern) result = yield* testPattern(pattern, buffer)
      } else {
        const raw = this.expandKey(key)
        const pattern = entry.useRegex === undefined && raw.startsWith('/') ? this.pattern(raw, false, sensitive) : null
        if (pattern) result = yield* testPattern(pattern, buffer)
        else if (raw && sensitive) {
          buffer.exact ??= new LiteralIndex(buffer.raw)
          result = buffer.exact.matches(raw, whole)
        } else if (raw) {
          buffer.lower ??= new LiteralIndex(buffer.raw.toLowerCase())
          result = buffer.lower.matches(raw.toLowerCase(), whole)
        }
      }
      if (result === null) unknown = true
      else if (result) {
        hits++
        if (mode === 'any') return hits
      } else if (mode === 'all') return 0
    }
    if (unknown)
      throw new DomainError(
        'LORE_REGEX_TIMEOUT',
        {},
        entry.title ? { label: '世界书条目', name: entry.title } : undefined,
      )
    return hits
  }

  *match(entry: LoreEntry, scoring = false): Steps<number> {
    const primary = yield* this.count(entry, entry.keys, scoring ? 'score' : 'any')
    if (!primary || !entry.secondary.length || entry.useRegex) return primary
    const requireAll = entry.logic === 'all' || entry.logic === 'notAll'
    const secondary = yield* this.count(entry, entry.secondary, scoring ? 'score' : requireAll ? 'all' : 'any')
    const all = secondary === entry.secondary.length
    switch (entry.logic) {
      case 'all':
        return all ? primary + secondary : scoring ? primary : 0
      case 'any':
        return secondary || scoring ? primary + secondary : 0
      case 'none':
        return !secondary || scoring ? primary : 0
      case 'notAll':
        return !all || scoring ? primary : 0
    }
  }
}
