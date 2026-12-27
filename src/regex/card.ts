import { z } from 'zod'
import {
  type CardRuleView,
  importedPatternLimit,
  importedReplacementLimit,
  presetRuleLimit,
  ruleLimit,
} from '../../shared/regex.ts'
import { DomainError } from '../i18n/index.ts'
import { type ProjectionRule, validateRule } from './apply.ts'

type Names = { char: string; user: string }
type ParsedRule = { view: CardRuleView; rule?: ProjectionRule }
const depth = z
  .number()
  .int()
  .min(-1)
  .nullish()
  .transform((n) => (n === undefined || n === -1 ? null : n))
const script = z.object({
  id: z.string().max(180).optional(),
  runOnEdit: z.boolean().optional(),
  scriptName: z.string().optional(),
  findRegex: z.string().min(1),
  replaceString: z.string().default(''),
  placement: z.array(z.number().int()).max(16).default([]),
  disabled: z.boolean().default(false),
  markdownOnly: z.boolean().default(false),
  promptOnly: z.boolean().default(false),
  trimStrings: z.array(z.string().max(512)).max(32).default([]),
  substituteRegex: z
    .union([z.boolean(), z.number().int(), z.enum(['0', '1', '2'])])
    .default(0)
    .transform(Number),
  minDepth: depth,
  maxDepth: depth,
})

// Reduce presentation-only markup to text before substitution. Captures are inserted later,
// so user dialogue is never parsed as part of a template or evaluated as HTML.
function displayText(value: string) {
  return value
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>|<head\b[^>]*>[\s\S]*?<\/head\s*>|<!--[\s\S]*?-->/gi, '')
    .replace(/(?<!\$)<\/?(?:br|p|h[1-6]|li|div|section|summary|tr|details)\b[^>]*>/gi, '\n')
    .replace(/(?<!\$)<\/?[a-z][^>]*>/gi, '')
    .replace(/^[ \t]*```(?:html)?[ \t]*$/gim, '')
    .replace(/\n\s*\n/g, '\n\n')
    .trim()
}

function parse(raw: unknown, index: number, names: Names, preset: boolean): ParsedRule {
  const view: CardRuleView = {
    index,
    name: `#${index + 1}`,
    pattern: '',
    replacement: '',
    role: 'both',
    scope: 'both',
    minDepth: null,
    maxDepth: null,
    defaultEnabled: false,
    enabled: false,
  }
  const skip = (problem: NonNullable<CardRuleView['problem']>): ParsedRule => ({ view: { ...view, problem } })
  // Check array lengths before allocating validation results for large cards.
  if (raw && typeof raw === 'object') {
    if ('placement' in raw && Array.isArray(raw.placement) && raw.placement.length > 16) return skip('limit')
    if ('trimStrings' in raw && Array.isArray(raw.trimStrings) && raw.trimStrings.length > 32) return skip('limit')
  }
  const result = script.safeParse(raw)
  if (!result.success) return skip(result.error.issues.some((i) => i.code === 'too_big') ? 'limit' : 'invalid')
  const {
    scriptName,
    findRegex,
    replaceString,
    disabled,
    markdownOnly,
    promptOnly,
    trimStrings,
    placement,
    minDepth,
    maxDepth,
    substituteRegex,
  } = result.data
  if (preset) {
    view.id = result.data.id
    view.trimStrings = trimStrings
    view.runOnEdit = result.data.runOnEdit
  }
  view.name = scriptName?.slice(0, 120).trim() || view.name
  const maxPattern = preset ? importedPatternLimit : 512
  const maxReplacement = preset ? importedReplacementLimit : 4000
  view.pattern = findRegex.slice(0, maxPattern + 7)
  view.replacement = replaceString.slice(0, maxReplacement)
  view.minDepth = minDepth
  view.maxDepth = maxDepth
  // When neither flag is set, project onto both display and context while preserving the original message.
  view.scope = markdownOnly === promptOnly ? 'both' : markdownOnly ? 'display' : 'context'
  const user = placement.includes(1)
  const assistant = placement.includes(2)
  if (!user && !assistant) return skip('placement')
  view.role = user && assistant ? 'both' : user ? 'user' : 'assistant'
  if (placement.some((p) => p !== 1 && p !== 2)) view.partial = true
  if (minDepth !== null && maxDepth !== null && minDepth > maxDepth) return skip('invalid')
  if (findRegex.length > maxPattern + 7 || replaceString.length > maxReplacement) return skip('limit')
  let replacement = replaceString
  if (preset && /<(?:script|iframe|object|embed|form)\b|<[a-z][^>]*\son[a-z]+\s*=|javascript\s*:/i.test(replaceString))
    return skip('interactive')
  if (
    preset &&
    view.scope === 'display' &&
    /<(?:html|style|div|span|summary|details|section|p|br|h[1-6])\b/i.test(replaceString)
  ) {
    replacement = displayText(replaceString)
    view.staticText = true
    if (!replacement) return skip('interactive')
  }
  const end = findRegex.startsWith('/') ? findRegex.lastIndexOf('/') : -1
  const flags = end > 0 ? findRegex.slice(end + 1) : ''
  const source = end > 0 ? findRegex.slice(1, end) : findRegex
  if (source.length > maxPattern) return skip('limit')
  if (!source) return skip('invalid')
  if (substituteRegex !== 0 && substituteRegex !== 1 && substituteRegex !== 2) return skip('macro')
  view.substituteRegex = substituteRegex
  const rule: ProjectionRule = {
    role: view.role,
    scope: view.scope,
    minDepth,
    maxDepth,
    pattern: source,
    flags,
    replacement,
    origin: preset ? 'preset' : 'card',
    substituteRegex,
    trimStrings,
    names,
  }
  try {
    validateRule(rule)
  } catch (error) {
    if (!(error instanceof DomainError)) throw error
    if (error.code === 'REGEX_MACRO') return skip('macro')
    if (error.code === 'REGEX_OUTPUT_LIMIT' || error.code === 'PROMPT_EXPANSION_TOO_LARGE') return skip('limit')
    return skip('invalid')
  }
  view.defaultEnabled = !disabled
  return { view, rule }
}
export function parseCardRules(raw: unknown, names: Names) {
  return parseImportedRules(raw, names, 'card')
}

export function parseImportedRules(raw: unknown, names: Names, source: 'card' | 'preset') {
  const items: unknown[] = raw == null ? [] : Array.isArray(raw) ? raw : [null]
  const rules = items
    .slice(0, source === 'card' ? ruleLimit : presetRuleLimit)
    .map((item, index) => parse(item, index, names, source === 'preset'))
  return { rules, truncated: items.length - rules.length }
}
