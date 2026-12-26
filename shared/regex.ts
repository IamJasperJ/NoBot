import { z } from 'zod'

export const ruleLimit = 32
const substitution = z.union([z.literal(0), z.literal(1), z.literal(2)])
export const regexRule = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scope: z.enum(['display', 'context']),
  role: z.enum(['user', 'assistant', 'both']),
  pattern: z.string().min(1).max(512),
  flags: z.string().max(5),
  substituteRegex: substitution.optional(),
  replacement: z.string().max(4000),
  priority: z.number().int().min(0).max(999),
  enabled: z.boolean(),
})

export const storedRules = regexRule.extend({ id: z.string().uuid() }).array().max(ruleLimit)
export type RegexRule = z.infer<typeof regexRule>
export type StoredRule = z.infer<typeof storedRules>[number]
export type CardRuleView = {
  index: number
  name: string
  pattern: string
  replacement: string
  substituteRegex?: RegexRule['substituteRegex']
  role: RegexRule['role']
  scope: RegexRule['scope'] | 'both'
  minDepth: number | null
  maxDepth: number | null
  enabled: boolean
  defaultEnabled: boolean
  problem?: 'invalid' | 'placement' | 'macro' | 'limit'
  partial?: boolean
}
export type CardRuleSet = {
  characterId: string
  name: string
  fingerprint: string
  rules: CardRuleView[]
  truncated: number
}
export type RuleSet = { revision: number; rules: StoredRule[]; cards?: CardRuleSet[] }
