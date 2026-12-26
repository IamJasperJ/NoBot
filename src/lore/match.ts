import { type Context, createContext, Script } from 'node:vm'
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

type BufferText = { raw: string; lower?: string }

// Pass patterns as data to a fixed script. Bound complex regexes per match and per scan.
const testPattern = new Script('pattern.lastIndex = 0; pattern.test(input)')
export function patternFor(key: string) {
  const parts = /^\/(.+)\/([gimsuy]*)$/s.exec(key)
  if (!parts || /(^|[^\\])\//.test(parts[1]!)) return null
  try {
    return new RegExp(parts[1]!, parts[2])
  } catch {
    return null
  }
}

class PatternMatcher {
  private compiled = new Map<string, RegExp | null>()
  private context?: Context
  private remaining = 40
  private failed = new Set<string>()
  test(key: string, input: string, explicit: boolean, sensitive: boolean) {
    const cacheKey = explicit ? `${sensitive ? 'case' : 'fold'}/${key}` : key
    let pattern = this.compiled.get(cacheKey)
    if (pattern === undefined) {
      pattern = patternFor(key)
      if (!pattern && explicit && !key.startsWith('/')) {
        try {
          pattern = new RegExp(key, sensitive ? '' : 'i')
        } catch {
          pattern = null
        }
      }
      this.compiled.set(cacheKey, pattern)
    }
    if (!pattern) return undefined
    // Short patterns without repetition, alternatives, or backreferences can skip the VM timer.
    if (pattern.source.length <= 256 && !/[+*?{}()|\\]/.test(pattern.source)) {
      pattern.lastIndex = 0
      return pattern.test(input)
    }
    if (this.remaining <= 0 || this.failed.has(key)) return null
    this.context ??= createContext({}, { codeGeneration: { strings: false, wasm: false } })
    this.context.pattern = pattern
    this.context.input = input
    const start = performance.now()
    try {
      return testPattern.runInContext(this.context, {
        timeout: Math.max(1, Math.min(12, Math.ceil(this.remaining))),
      }) as boolean
    } catch {
      this.failed.add(key)
      return null
    } finally {
      this.remaining -= performance.now() - start
    }
  }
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
  private patterns = new PatternMatcher()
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

  private buffer(entry: LoreEntry) {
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

  // Group scoring needs every match. Ordinary activation can stop at the first primary match.
  match(entry: LoreEntry, scoring = false) {
    const buffer: BufferText = this.buffer(entry)
    const sensitive = entry.caseSensitive ?? this.settings.caseSensitive
    const whole = entry.matchWholeWords ?? this.settings.matchWholeWords
    let timedOut = false
    let invalid = false
    const has = (key: string) => {
      const raw = key.includes('{{') || key.includes('<') ? this.expand(key).trim() : key
      if (!raw) return false
      if (entry.useRegex === true || (entry.useRegex === undefined && raw.startsWith('/'))) {
        const result = this.patterns.test(raw, buffer.raw, entry.useRegex === true, sensitive)
        if (result === undefined && entry.useRegex) {
          invalid = true
          return false
        }
        if (result === null) timedOut = true
        if (result !== undefined) return !!result
      }
      if (!sensitive) buffer.lower ??= buffer.raw.toLowerCase()
      const text = sensitive ? buffer.raw : buffer.lower!
      const term = sensitive ? raw : raw.toLowerCase()
      if (!whole || /\s/.test(term)) return text.includes(term)
      let at = text.indexOf(term)
      while (at !== -1) {
        if (!/\w/.test(text[at - 1] ?? '') && !/\w/.test(text[at + term.length] ?? '')) return true
        at = text.indexOf(term, at + 1)
      }
      return false
    }
    let primary = 0
    for (const key of entry.keys)
      if (has(key)) {
        primary++
        if (!scoring && !entry.useRegex) break
      }
    if (timedOut) return -1
    if (invalid) return 0
    if (!primary || !entry.secondary.length || entry.useRegex) return primary
    let secondary = 0
    for (const key of entry.secondary) if (has(key)) secondary++
    if (timedOut) return -1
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
