import { createContext, Script } from 'node:vm'
import {
  type CardRuleView,
  importedPatternLimit,
  importedReplacementLimit,
  type RegexRule,
  type RegexSource,
} from '../../shared/regex.ts'
import { DomainError } from '../i18n/index.ts'
import { expandTemplate, hasMacros, splitTemplate } from '../macros/engine.ts'
import { participantNames } from '../macros/names.ts'
import { validRead } from '../variables/macros.ts'
import type { Bindings } from './bindings.ts'
import type { ProjectionCache } from './cache.ts'

export type ProjectionSource = RegexSource | 'commandInput'
type Transform = (
  source: ProjectionSource,
  text: string,
  depth?: number,
  speakerId?: string | null,
  edited?: boolean,
) => string
const limit = 128 * 1024

export interface MacroRenderer {
  cache?: ProjectionCache
  snapshot?: (ids: Set<string>) => Bindings
  (
    text: string,
    speakerId?: string | null,
    escaped?: boolean,
    unsupported?: Set<string>,
    literal?: (text: string) => string,
  ): string
}

export type ProjectionRule = Pick<CardRuleView, 'role' | 'sources' | 'scope' | 'minDepth' | 'maxDepth'> &
  Pick<RegexRule, 'pattern' | 'flags' | 'replacement' | 'substituteRegex'> & {
    // Only source-stage rules are conditional on edits. Display and prompt rules always project.
    runOnEdit?: boolean
    origin?: 'card' | 'preset' | 'global'
    name?: string
    speakerId?: string
    names: { char: string; user: string }
    trimStrings: string[]
  }
export type Rule = RegexRule | ProjectionRule
export function targets(rule: Rule, source: RegexSource) {
  if ('sources' in rule) return rule.sources.includes(source)
  return rule.role === 'both' ? source === 'user' || source === 'assistant' : rule.role === source
}

// Match only explicit inline sections. Provider transcripts stay private.
function publicReasoning(text: string, transform: (body: string) => string) {
  let open: RegExpMatchArray | undefined
  let output = ''
  let start = 0
  for (const tag of text.matchAll(/<(\/?)(think|reasoning)>/gi)) {
    if (!tag[1]) open = tag
    else if (open && open[2]!.toLowerCase() === tag[2]!.toLowerCase()) {
      const body = open.index! + open[0].length
      output += text.slice(start, body) + transform(text.slice(body, tag.index))
      start = tag.index!
      open = undefined
      if (output.length > limit) throw new DomainError('REGEX_OUTPUT_LIMIT')
    }
  }
  if (!start) return text
  if (output.length + text.length - start > limit) throw new DomainError('REGEX_OUTPUT_LIMIT')
  return output + text.slice(start)
}
type Capture = number | { group: string }
const matchToken = /^\{\{\s*match\s*\}\}$/i
const containsMatch = /\{\{\s*match\s*\}\}/i
type Part = string | Capture | ((match: RegExpMatchArray) => string)

function dynamic(rule: Rule) {
  return (
    hasMacros(rule.replacement) ||
    (!!rule.substituteRegex && hasMacros(rule.pattern)) ||
    ('trimStrings' in rule && rule.trimStrings.some(hasMacros))
  )
}
export const usesRegexMacros = (rules: readonly Rule[]) => rules.some(dynamic)

// Validate macros and patterns without reading chat variables or invoking plugins during setup.
function standalone(rule: Rule, validate = false): MacroRenderer {
  const { char, user } = 'names' in rule ? rule.names : { char: 'NoBot', user: 'User' }
  const vars = {
    ...participantNames(user, char, []),
    ...(validate && { world: '1', location: '1', storytime: '1', model: '1' }),
  }
  return (source, _, escaped, unknown, literal) =>
    expandTemplate(source, literal ? { ...vars, match: () => literal('$0') } : vars, unknown, undefined, {
      now: 0,
      resolve(name, args) {
        return validate && validRead(name, args) ? '1' : undefined
      },
      transformValue: escaped ? RegExp.escape : undefined,
      literal,
    })
}

export function validateRule(rule: Rule) {
  if (rule.minDepth != null && rule.maxDepth != null && rule.minDepth > rule.maxDepth)
    throw new DomainError('REGEX_INVALID')
  if (rule.role === 'world' && rule.scope === 'display') throw new DomainError('REGEX_INVALID')
  compileRule(rule, standalone(rule, true))
}

// A leading all-character star can already reach every later start. Retrying from
// each offset makes a missing delimiter quadratic. Keep normal search for alternatives
// and backreferences, where changing the starting offset can change which match wins.
function coversLaterStarts(source: string, flags: string) {
  const prefix = /^(?:\((\[[\\sS]+\]|\.)\*\??\)(?![?*+{])|(\[[\\sS]+\]|\.)\*)/.exec(source)
  const atom = prefix?.[1] ?? prefix?.[2]
  return (
    (atom === '[\\s\\S]' || atom === '[\\S\\s]' || (atom === '.' && flags.includes('s'))) &&
    !/\||\\(?:[1-9]|k<)/.test(source)
  )
}

function expression(pattern: string, flags: string, maxLength: number) {
  if (pattern.length > maxLength) throw new DomainError('REGEX_OUTPUT_LIMIT')
  if (!pattern || !/^[gimsu]*$/.test(flags)) throw new DomainError('REGEX_INVALID')
  try {
    const global = flags.includes('g') ? flags : `${flags}g`
    return new RegExp(pattern, coversLaterStarts(pattern, flags) ? `${global}y` : global)
  } catch {
    throw new DomainError('REGEX_INVALID')
  }
}

function captures(input: string, card: boolean): (string | Capture)[] {
  return input.split(card ? /(\$\d+|\$<[^>]+>)/g : /(\$(?:[$&]|\d+|<[^>]+>))/g).map((part, i) => {
    if (i % 2 === 0) return part
    if (part === '$$') return '$'
    if (part === '$&') return 0
    if (part.startsWith('$<')) return { group: part.slice(2, -1) }
    const n = Number(part.slice(1))
    return Number.isSafeInteger(n) ? n : ''
  })
}

export function compileRule(rule: Rule, render?: MacroRenderer, speakerId?: string | null) {
  const { pattern, flags, replacement, substituteRegex } = rule
  const global = flags.includes('g')
  const card = 'trimStrings' in rule ? rule : undefined
  const maxReplacement = card ? importedReplacementLimit : 4000
  function expand(source: string, escaped = false, literal?: (text: string) => string) {
    if (!hasMacros(source)) return source
    if (/\{\{\s*(?:last(?:user|char)?message|input|original)\s*\}\}/i.test(source)) throw new DomainError('REGEX_MACRO')
    const unknown = new Set<string>()
    render ??= standalone(rule)
    const value = render(source, card?.speakerId ?? speakerId, escaped, unknown, literal)
    if (unknown.size) throw new DomainError('REGEX_MACRO')
    if (!literal && value.length > maxReplacement) throw new DomainError('REGEX_OUTPUT_LIMIT')
    return value
  }
  const regex = expression(
    substituteRegex ? expand(pattern, substituteRegex === 2) : pattern,
    flags,
    card ? importedPatternLimit : 512,
  )
  const trims = card?.trimStrings.map((s) => expand(s)).filter(Boolean) ?? []
  function capture(match: RegExpMatchArray, part: Capture) {
    if (!card && typeof part === 'number' && part >= match.length) return `$${part}`
    let value = (typeof part === 'number' ? match[part] : match.groups?.[part.group]) ?? ''
    for (const trim of trims) value = value.replaceAll(trim, '')
    return value
  }
  // Expand only capture references written in the template. Macro results and matches are literal text.
  function compileParts(): Part[] {
    if (!hasMacros(replacement)) return captures(replacement, !!card)
    if (!replacement.includes('$') && !containsMatch.test(replacement)) return [expand(replacement)]
    return splitTemplate(replacement).flatMap((chunk): Part[] => {
      if (typeof chunk === 'string') return captures(chunk, !!card)
      if (matchToken.test(chunk.macro)) return [0]
      if (!/\$(?:\d+|<[^>]+>|[$&])/.test(chunk.macro) && !containsMatch.test(chunk.macro)) return [expand(chunk.macro)]
      // Evaluate nested captures such as {{reverse::$1}} per match. Parse conditions before substitution.
      expand(chunk.macro, false, () => '1')
      return [
        (match) =>
          expand(chunk.macro, false, (text) => {
            let value = ''
            for (const part of captures(text, !!card)) {
              value += typeof part === 'string' ? part : capture(match, part)
              if (value.length > limit) throw new DomainError('REGEX_OUTPUT_LIMIT')
            }
            return value
          }),
      ]
    })
  }
  const parts = compileParts()
  if (
    trims.some((s) => s.length > 512) ||
    parts.reduce<number>((n, p) => n + (typeof p === 'string' ? p.length : 0), 0) > maxReplacement
  )
    throw new DomainError('REGEX_OUTPUT_LIMIT')
  // Expand captures incrementally to avoid allocating a replacement larger than the output limit.
  return function apply(text: string) {
    if (card && !text) return text
    let output = ''
    let start = 0
    for (const match of text.matchAll(regex)) {
      output += text.slice(start, match.index)
      for (const part of parts) {
        if (typeof part === 'string') output += part
        else output += typeof part === 'function' ? part(match) : capture(match, part)
        if (output.length > limit) throw new DomainError('REGEX_OUTPUT_LIMIT')
      }
      start = match.index + match[0].length
      if (!global) break
    }
    if (output.length + text.length - start > limit) throw new DomainError('REGEX_OUTPUT_LIMIT')
    return output + text.slice(start)
  }
}

// Only static programs are reusable. Never retain a renderer, variable or message in this cache.
const compiledRules = new Map<string, ReturnType<typeof compileRule>>()
function staticRule(rule: Rule) {
  const key = JSON.stringify(rule)
  const cached = compiledRules.get(key)
  if (cached) return cached
  const apply = compileRule(rule)
  if (compiledRules.size >= 64) compiledRules.delete(compiledRules.keys().next().value!)
  compiledRules.set(key, apply)
  return apply
}

export const growthLimit = 2 * 1024 * 1024
const project = new Script('project()')
// Reserve the worker watchdog for startup and termination. Normal work is bounded
// by individual message deadlines, including all the rules that apply to a row.
const deadlineMs = 500
function needsGuard(rule: Rule, macros = dynamic(rule)) {
  // Only short, static literal substitutions have neither backtracking nor capture expansion.
  return macros || rule.pattern.length > 64 || /[.*+?^$(){}[\]\\|]/.test(rule.pattern) || rule.replacement.includes('$')
}
export function projectionRows(rules: Rule[]) {
  return rules.some((rule) => needsGuard(rule)) ? 12 : 64
}

export function ruleProjector(rules: Rule[], render?: MacroRenderer) {
  let current: Rule | undefined
  const compiled = rules.map((rule) => {
    const macros = dynamic(rule)
    const guarded = needsGuard(rule, macros)
    const bound = ('trimStrings' in rule && rule.origin === 'card') || (!('sources' in rule) && rule.role === 'user')
    let shared: ReturnType<typeof compileRule> | undefined
    const cache = macros && !bound ? new Map<string | null, ReturnType<typeof compileRule>>() : undefined
    function select(id: string | null) {
      // A substitution can produce an invalid expression for just one author.
      // Compile only when a matching row actually uses this rule.
      if (!cache) {
        shared ??= macros ? compileRule(rule, render) : staticRule(rule)
        return shared
      }
      let apply = cache.get(id)
      if (!apply) {
        apply = compileRule(rule, render, id)
        cache.set(id, apply)
      }
      return apply
    }
    return { rule, select, guarded }
  })
  const forSource = (source: RegexSource) => compiled.filter(({ rule }) => targets(rule, source))
  const programs = {
    user: forSource('user'),
    assistant: forSource('assistant'),
    command: forSource('command'),
    world: forSource('world'),
    reasoning: forSource('reasoning'),
  }
  // A rule targeting both channels must not transform the same inline section twice.
  const inline = programs.reasoning.filter(({ rule }) => !targets(rule, 'assistant'))
  let remaining = growthLimit
  let growth = 0
  function apply(program: typeof compiled, text: string, depth?: number, speakerId?: string | null, edited?: boolean) {
    for (const { rule, select } of program) {
      if (edited && 'runOnEdit' in rule && rule.runOnEdit === false) continue
      if ('speakerId' in rule && rule.speakerId && speakerId !== undefined && speakerId !== rule.speakerId) continue
      if (
        depth !== undefined &&
        ((rule.minDepth != null && depth < rule.minDepth) || (rule.maxDepth != null && depth > rule.maxDepth))
      )
        continue
      // Cache chat rules by original speaker. Card rules stay bound to the character that enabled them.
      current = rule
      const next = select(speakerId ?? null)(text)
      growth += Math.max(0, next.length - text.length)
      if (growth > remaining) throw new DomainError('REGEX_OUTPUT_LIMIT')
      text = next
    }
    return text
  }
  const applyRow: Transform = (source, text, depth, speakerId, edited) => {
    if (source === 'world' && !text) return text
    if (source === 'commandInput') {
      const command = apply(programs.command, text, depth, undefined, edited)
      return apply(programs.user, command, depth, undefined, edited)
    }
    const owner = source === 'user' || (source === 'command' && !speakerId) ? undefined : (speakerId ?? null)
    if (source === 'assistant' && inline.length && text.includes('<'))
      text = publicReasoning(text, (body) => apply(inline, body, depth, owner, edited))
    return apply(programs[source], text, depth, owner, edited)
  }
  const guarded = new Set<string>()
  for (const [source, entries] of Object.entries(programs))
    if (entries.some((entry) => entry.guarded)) guarded.add(source)
  if (guarded.has('command') || guarded.has('user')) guarded.add('commandInput')
  if (guarded.has('reasoning')) guarded.add('assistant')
  const context = guarded.size ? createContext({}, { codeGeneration: { strings: false, wasm: false } }) : undefined
  function protectedRow(work: () => string) {
    if (!context) return work()
    context.project = work
    try {
      return project.runInContext(context, { timeout: deadlineMs }) as string
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
        throw new DomainError('REGEX_TIMEOUT')
      throw error
    } finally {
      delete context.project
    }
  }
  const transform: Transform = (source, text, depth, speakerId, edited) => {
    current = undefined
    growth = 0
    const value = guarded.has(source)
      ? protectedRow(() => applyRow(source, text, depth, speakerId, edited))
      : applyRow(source, text, depth, speakerId, edited)
    // Interrupted rows return no output and consume none of the shared expansion budget.
    remaining -= growth
    return value
  }
  function run<T>(work: (apply: Transform) => T): T {
    return work(transform)
  }
  function* rows(length: number, project: (apply: Transform, index: number) => void) {
    let index = 0
    while (index < length) {
      // Yielding to the scheduler never changes a match or resets the output budget.
      const end = Math.min(length, index + 64)
      const deadline = performance.now() + 4
      do {
        project(transform, index++)
      } while (index < end && performance.now() < deadline)
      if (index < length) yield
    }
  }
  return {
    transform,
    run,
    rows,
    get current() {
      return current
    },
    get remaining() {
      return remaining
    },
  }
}

export function applyRules<T>(rules: Rule[], work: (transform: Transform) => T, render?: MacroRenderer): T {
  return ruleProjector(rules, render).run(work)
}
