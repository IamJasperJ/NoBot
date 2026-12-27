import { Script } from 'node:vm'
import {
  type CardRuleView,
  importedPatternLimit,
  importedReplacementLimit,
  type RegexRule,
} from '../../shared/regex.ts'
import { DomainError } from '../i18n/index.ts'
import { expandTemplate, hasMacros, splitTemplate } from '../macros/engine.ts'
import { participantNames } from '../macros/names.ts'
import { isSharedRead } from '../variables/macros.ts'
import { variableName } from '../variables/schema.ts'

type Role = 'user' | 'assistant'
type Transform = (role: Role, text: string, depth?: number, speakerId?: string | null) => string
const limit = 128 * 1024

export interface MacroRenderer {
  speakers?: () => readonly string[]
  (
    text: string,
    speakerId?: string | null,
    escaped?: boolean,
    unsupported?: Set<string>,
    literal?: (text: string) => string,
  ): string
}

export type ProjectionRule = Pick<CardRuleView, 'role' | 'scope' | 'minDepth' | 'maxDepth'> &
  Pick<RegexRule, 'pattern' | 'flags' | 'replacement' | 'substituteRegex'> & {
    origin?: 'card' | 'preset'
    speakerId?: string
    names: { char: string; user: string }
    trimStrings: string[]
  }
type Rule = RegexRule | ProjectionRule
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
        if (!validate || !isSharedRead(name) || !variableName.safeParse(args[0]).success) return
        const indexed = name === 'getvarkey' || name === 'getvarindex'
        return args.length === (indexed ? 2 : 1) ? '1' : undefined
      },
      transformValue: escaped ? RegExp.escape : undefined,
      literal,
    })
}

export function validateRule(rule: Rule) {
  compileRule(rule, standalone(rule, true))
}

function expression(pattern: string, flags: string, maxLength: number) {
  if (pattern.length > maxLength) throw new DomainError('REGEX_OUTPUT_LIMIT')
  if (!pattern || !/^[gimsu]*$/.test(flags)) throw new DomainError('REGEX_INVALID')
  try {
    return new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`)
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
  const preset = card?.origin === 'preset'
  const maxReplacement = preset ? importedReplacementLimit : 4000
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
    preset ? importedPatternLimit : 512,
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

// Run a fixed host call under one timeout per page or prompt. User input never becomes executable code.
const batch = new Script('project()')
export function applyRules<T>(rules: Rule[], work: (transform: Transform) => T, render?: MacroRenderer): T {
  // Load shared variables and speakers before matching so database reads do not consume the regex time budget.
  let actors: readonly string[] | undefined
  const compiled = rules.map((rule) => {
    if (('trimStrings' in rule && rule.origin !== 'preset') || rule.role === 'user' || !dynamic(rule)) {
      const apply = compileRule(rule, render)
      return { rule, select: () => apply }
    }
    actors ??= render?.speakers?.() ?? []
    const cache = new Map<string | null, ReturnType<typeof compileRule>>()
    function select(id: string | null) {
      let apply = cache.get(id)
      if (!apply) {
        apply = compileRule(rule, render, id)
        cache.set(id, apply)
      }
      return apply
    }
    if (rule.role === 'both' || !actors.length) select(null)
    for (const id of actors) select(id)
    return { rule, select }
  })
  const project = () => {
    let remaining = 2 * 1024 * 1024
    return work((role, text, depth, speakerId) => {
      for (const { rule, select } of compiled) {
        if (rule.role !== 'both' && rule.role !== role) continue
        if ('trimStrings' in rule) {
          if (role === 'assistant' && rule.speakerId !== undefined && speakerId !== rule.speakerId) continue
          if (
            depth !== undefined &&
            ((rule.minDepth !== null && depth < rule.minDepth) || (rule.maxDepth !== null && depth > rule.maxDepth))
          )
            continue
        }
        // Cache chat rules by original speaker. Card rules stay bound to the character that enabled them.
        const next = select(role === 'assistant' ? (speakerId ?? null) : null)(text)
        remaining -= Math.max(0, next.length - text.length)
        if (remaining < 0) throw new DomainError('REGEX_OUTPUT_LIMIT')
        text = next
      }
      return text
    })
  }
  try {
    return batch.runInNewContext({ project }, { timeout: 32, contextCodeGeneration: { strings: false, wasm: false } })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT')
      throw new DomainError('REGEX_TIMEOUT')
    throw error
  }
}
