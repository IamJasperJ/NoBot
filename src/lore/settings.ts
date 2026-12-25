import { z } from 'zod'

const depth = z.number().int().min(0).max(1000)
const strategies = ['evenly', 'characterFirst', 'globalFirst'] as const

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

// Import only scan settings. Character bindings, book names, and global selections stay local.
export function importLoreSettings(raw: unknown) {
  const data = z.record(z.string(), z.unknown()).parse(raw)
  const strategy = data.world_info_character_strategy
  return loreSettings.parse({
    scanDepth: data.world_info_depth,
    includeNames: data.world_info_include_names,
    matchWholeWords: data.world_info_match_whole_words,
    caseSensitive: data.world_info_case_sensitive,
    loreBudgetPercent: data.world_info_budget,
    loreBudget: data.world_info_budget_cap,
    recursive: data.world_info_recursive,
    recursion: data.world_info_max_recursion_steps,
    minActivations: data.world_info_min_activations,
    minActivationDepth: data.world_info_min_activations_depth_max,
    useGroupScoring: data.world_info_use_group_scoring,
    characterStrategy: typeof strategy === 'number' ? strategies[strategy] : undefined,
  })
}
