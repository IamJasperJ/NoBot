import { z } from 'zod'

export const ruleSources = { global: '账号全局正则', chat: '会话规则', card: '角色卡正则', preset: '预设正则' } as const
export const ruleLimit = 32
export const presetRuleLimit = 128
export const importedPatternLimit = 4096
export const importedReplacementLimit = 32768
export const presetRegex = z.strictObject({
  source: z.enum(['regex_scripts', 'SPreset']),
  scripts: z.array(z.record(z.string(), z.unknown()).nullable()).max(presetRuleLimit),
  conflicts: z.array(z.number().int().nonnegative()).max(presetRuleLimit),
  truncated: z.number().int().nonnegative(),
})
export type PresetRegex = z.infer<typeof presetRegex>
const substitution = z.union([z.literal(0), z.literal(1), z.literal(2)])
const depth = z.number().int().min(0).max(10000).nullish()
export const regexRule = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scope: z.enum(['display', 'context']),
  role: z.enum(['user', 'assistant', 'both', 'command', 'world', 'reasoning']),
  minDepth: depth,
  maxDepth: depth,
  pattern: z.string().min(1).max(512),
  flags: z.string().max(5),
  substituteRegex: substitution.optional(),
  replacement: z.string().max(4000),
  priority: z.number().int().min(0).max(999),
  enabled: z.boolean(),
})

export const storedRules = regexRule.extend({ id: z.string().uuid() }).array().max(ruleLimit)
export type RegexRule = z.infer<typeof regexRule>
export type RegexSource = Exclude<RegexRule['role'], 'both'>
export type StoredRule = z.infer<typeof storedRules>[number]
export type CardRuleView = {
  destination?: { display: boolean; prompt: boolean }
  placements?: number[]
  id?: string
  trimStrings?: string[]
  runOnEdit?: boolean
  index: number
  name: string
  pattern: string
  replacement: string
  substituteRegex?: RegexRule['substituteRegex']
  role: RegexRule['role']
  sources: RegexSource[]
  scope: RegexRule['scope'] | 'both'
  minDepth: number | null
  maxDepth: number | null
  enabled: boolean
  defaultEnabled: boolean
  problem?: 'invalid' | 'placement' | 'macro' | 'limit' | 'interactive'
  richText?: boolean
  partial?: boolean
  worldSkipped?: boolean
}
export type CardRuleSet = {
  characterId: string
  name: string
  fingerprint: string
  rules: CardRuleView[]
  truncated: number
}
export type PresetRuleSet = Omit<CardRuleSet, 'characterId'> &
  Pick<PresetRegex, 'source' | 'conflicts'> & {
    presetId: string
    mode: 'default' | 'custom' | 'stale'
  }
export type RuleSet = {
  revision: number
  rules: StoredRule[]
  cards?: CardRuleSet[]
  preset?: PresetRuleSet
  paused?: boolean
}
