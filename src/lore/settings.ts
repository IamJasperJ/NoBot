import { z } from 'zod'
import { scanFields, scanKeys, strategies } from '../../shared/prompt-exchange.ts'

const depth = z.number().int().min(0).max(1000)

// SillyTavern calculates the lore percentage after reserving output tokens. A zero cap adds no limit.
export const loreSettings = z.object({
  scanDepth: depth.default(2),
  includeNames: z.boolean().default(true),
  matchWholeWords: z.boolean().default(true),
  caseSensitive: z.boolean().default(false),
  loreBudgetPercent: z.number().min(0).max(100).default(25),
  loreBudget: z.number().int().min(0).default(0),
  recursive: z.boolean().default(true),
  recursion: depth.default(0),
  minActivations: z.number().int().min(0).default(0),
  minActivationDepth: depth.default(0),
  useGroupScoring: z.boolean().default(false),
  characterStrategy: z.enum(strategies).default('characterFirst'),
})
export type LoreSettings = z.infer<typeof loreSettings>

export function loreBudget(settings: LoreSettings, maxContext: number) {
  const allowance = Math.max(1, Math.round((maxContext * settings.loreBudgetPercent) / 100))
  return settings.loreBudget > 0 ? Math.min(allowance, settings.loreBudget) : allowance
}

export function importLoreSettings(raw: unknown) {
  const data = z.record(z.string(), z.unknown()).parse(raw)
  const strategy = data.world_info_character_strategy
  return loreSettings.parse({
    ...Object.fromEntries(scanKeys.map((key) => [key, data[scanFields[key]]])),
    characterStrategy: typeof strategy === 'number' ? strategies[strategy] : undefined,
  })
}
