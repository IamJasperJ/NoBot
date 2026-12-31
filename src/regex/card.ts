import { z } from 'zod'
import { messageDocuments } from '../../shared/message-markup.ts'
import {
  type CardRuleView,
  importedPatternLimit,
  importedReplacementLimit,
  presetRuleLimit,
  type RegexSource,
  ruleLimit,
} from '../../shared/regex.ts'
import { DomainError } from '../i18n/index.ts'
import { type ProjectionRule, validateRule } from './apply.ts'

type Names = { char: string; user: string }
type ParsedRule = { view: CardRuleView; rule?: ProjectionRule }
const placements = new Map<number, RegexSource>([
  [1, 'user'],
  [2, 'assistant'],
  [3, 'command'],
  [5, 'world'],
  [6, 'reasoning'],
])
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

function parse(raw: unknown, index: number, names: Names, preset: boolean): ParsedRule {
  const view: CardRuleView = {
    index,
    name: `#${index + 1}`,
    pattern: '',
    replacement: '',
    role: 'both',
    sources: [],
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
  view.id = result.data.id
  view.trimStrings = trimStrings
  view.runOnEdit = result.data.runOnEdit
  view.destination = { display: markdownOnly, prompt: promptOnly }
  view.placements = placement
  view.name = scriptName?.slice(0, 120).trim() || view.name
  view.pattern = findRegex.slice(0, importedPatternLimit + 7)
  view.replacement = replaceString.slice(0, importedReplacementLimit)
  view.minDepth = minDepth
  view.maxDepth = maxDepth
  // When neither flag is set, project onto both display and context while preserving the original message.
  view.scope = markdownOnly === promptOnly ? 'both' : markdownOnly ? 'display' : 'context'
  for (const position of new Set(placement)) {
    const source = placements.get(position)
    // 世界书只有入模阶段。普通消息的双向投影不能把未开启 promptOnly 的规则带入世界书。
    if (source === 'world' && !promptOnly) {
      view.worldSkipped = true
      view.partial = true
    } else if (!source) view.partial = true
    else view.sources.push(source)
  }
  if (!view.sources.length) return skip('placement')
  view.role = view.sources.includes('user') && view.sources.includes('assistant') ? 'both' : view.sources[0]!
  if (view.sources.length === 1 && view.role === 'world') view.scope = 'context'
  if (minDepth !== null && maxDepth !== null && minDepth > maxDepth) return skip('invalid')
  if (findRegex.length > importedPatternLimit + 7 || replaceString.length > importedReplacementLimit)
    return skip('limit')
  // Only display rules may return an isolated HTML document. Reject inline scripts in prose.
  if (/<(?:script|iframe|object|embed|form)\b|<[a-z][^>]*\son[a-z]+\s*=|javascript\s*:/i.test(replaceString)) {
    if (view.scope !== 'display' || !messageDocuments(replaceString).some((part) => part.interactive))
      return skip('interactive')
  }
  if (view.scope !== 'context' && /<[a-z][^<>]*>/i.test(replaceString)) view.richText = true
  const end = findRegex.startsWith('/') ? findRegex.lastIndexOf('/') : -1
  const flags = end > 0 ? findRegex.slice(end + 1) : ''
  const source = end > 0 ? findRegex.slice(1, end) : findRegex
  if (source.length > importedPatternLimit) return skip('limit')
  if (!source) return skip('invalid')
  if (substituteRegex !== 0 && substituteRegex !== 1 && substituteRegex !== 2) return skip('macro')
  view.substituteRegex = substituteRegex
  const rule: ProjectionRule = {
    name: view.name,
    ...(!markdownOnly && !promptOnly && { runOnEdit: result.data.runOnEdit ?? false }),
    role: view.role,
    sources: view.sources,
    scope: view.scope,
    minDepth,
    maxDepth,
    pattern: source,
    flags,
    replacement: replaceString,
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
